"use client";

import { useCallback, useState } from "react";
import {
  GangSheetApiError,
  type CartItemDto,
  type GangSheetClient,
} from "@/lib/api/gangSheetClient";
import { postToParent, readEmbedContext } from "@/lib/embed";
import { buildHeaderText } from "@/lib/export/header";
import { exportPdf } from "@/lib/export/pdf";
import { exportPng } from "@/lib/export/png";
import { ExportError, type ExportContext } from "@/lib/export/types";
import { uid } from "@/lib/id";
import { generateOrderId } from "@/lib/orderId";
import { useBuilder } from "@/lib/store";
import type { ExportJob } from "@/lib/types";

// "Add to Cart" — the API-mode replacement for the Export button.
//
// The rendering half of this is deliberately identical to hooks/useExport.ts:
// the same exportPng()/exportPdf() calls, the same ExportContext built from the
// same sheets, the same progress stages feeding the same ExportQueue UI. The
// only difference is where the finished blob goes — S3 and the cart, instead of
// the user's downloads folder.

/** Filesystem-safe slug. Same rule useExport applies to the sheet name. */
function slug(name: string): string {
  return (
    name
      .trim()
      .replace(/[^a-z0-9]+/gi, "-")
      .replace(/^-+|-+$/g, "")
      .toLowerCase() || "gangsheet"
  );
}

export interface AddToCartSettings {
  /** Line-item name. Required, exactly as the export name is today. */
  name: string;
  quantity: number;
  dpi: number;
  /** Also attach a multi-page PDF proof alongside the production PNGs. */
  includePdf: boolean;
  /** Bake the preview background into the file. Off = transparent. */
  includeBackground: boolean;
  /** The rights acknowledgement. Must be true. */
  agreedToTerms: boolean;
}

export type AddToCartStage =
  | "idle"
  | "saving"
  | "validating"
  | "rendering"
  | "uploading"
  | "finalizing"
  | "done"
  | "error";

export interface AddToCartState {
  stage: AddToCartStage;
  progress: number;
  error: string | null;
  cartItem: CartItemDto | null;
  /**
   * Byte counts for the upload stage, so the dialog can say how far along a
   * multi-minute transfer is instead of showing one unmoving number.
   */
  transfer: { sentBytes: number; totalBytes: number; bytesPerSecond: number } | null;
}

export function useAddToCart(
  client: GangSheetClient | null,
  flush: () => Promise<void>
) {
  const [state, setState] = useState<AddToCartState>({
    stage: "idle",
    progress: 0,
    error: null,
    cartItem: null,
    transfer: null,
  });

  const run = useCallback(
    async (settings: AddToCartSettings): Promise<CartItemDto | null> => {
      if (!client) {
        setState({
          stage: "error",
          progress: 0,
          error: "This builder is not connected to a store session.",
          cartItem: null,
          transfer: null,
        });
        return null;
      }

      const store = useBuilder.getState();
      const { sheets, assets } = store;
      // Editing an existing order reuses its id, so finalize UPDATES the cart
      // line the shopper already has instead of creating a second one.
      const orderId = readEmbedContext().editingOrderId ?? generateOrderId();
      const base = `${slug(settings.name)}-${settings.dpi}dpi`;

      // Reuse the existing export-progress UI so the shopper sees the same
      // familiar bar the Export flow has always shown.
      const job: ExportJob = {
        id: uid(),
        format: settings.includePdf ? "pdf" : "png",
        dpi: settings.dpi,
        fileName: settings.name,
        stage: "queued",
        progress: 0,
      };
      store.upsertExportJob(job);
      const report = (
        stage: ExportJob["stage"],
        progress: number,
        uiStage: AddToCartStage
      ) => {
        store.upsertExportJob({ ...job, stage, progress: Math.round(progress) });
        setState((s) => ({ ...s, stage: uiStage, progress: Math.round(progress) }));
      };

      try {
        // ---- 1. make sure the server has the final state -------------------
        setState({ stage: "saving", progress: 0, error: null, cartItem: null, transfer: null });
        report("preparing", 2, "saving");
        await flush();

        // ---- 2. server-side pre-flight -------------------------------------
        report("preparing", 6, "validating");
        const validation = await client.validate();
        if (!validation.exportable) {
          const blocking = validation.issues
            .filter((i) => i.severity === "error")
            .map((i) => i.message)
            .join(" ");
          throw new ExportError(
            blocking || "This gang sheet cannot be added to the cart yet."
          );
        }

        // ---- 3. render, using the builder's own export engine ---------------
        // Identical contexts to useExport.runExport() — same elements, same
        // assets, same per-sheet config.
        const contexts: ExportContext[] = sheets.map((sh, i) => ({
          elements: sh.elements,
          assets,
          sheet: sh.config,
          sheetName: sh.name,
          // Identification strip above each sheet: the order this will become,
          // plus the shopper's name from the storefront handoff.
          header: buildHeaderText({
            orderId,
            customerName: store.customerName,
            sheetName: sh.name,
            widthIn: sh.config.widthIn,
            heightIn: sh.config.heightIn,
            sheetIndex: i + 1,
            sheetCount: sheets.length,
            quantity: settings.quantity,
          }),
        }));

        /**
         * Server-side rendering is behind a flag while it is being proven: the
         * render server draws with a different engine than the browser, and a
         * few real orders have to be compared before customers are moved onto
         * it. "optin" lets the team try it with ?serverRender=1 while everyone
         * else stays on the browser renderer.
         *
         * PDF proofs stay in the browser either way — the worker reports PDF as
         * unsupported rather than quietly producing something different.
         */
        const optedIn =
          typeof window !== "undefined" &&
          new URLSearchParams(window.location.search).get("serverRender") === "1";
        const useServerRender =
          !settings.includePdf &&
          (store.serverRender === "on" ||
            (store.serverRender === "optin" && optedIn));

        const artifacts: {
          name: string;
          s3Key: string;
          format: "png" | "pdf";
          sizeBytes: number;
        }[] = [];

        if (useServerRender) {
          // ---- 3+4. render on the server -----------------------------------
          //
          // The browser sends a few hundred bytes of instructions and the
          // render server writes the finished sheet straight to storage. The
          // file never touches this connection, which is where the minutes
          // went: a full sheet is tens of megabytes on the shopper's uplink.
          report("rendering", 10, "rendering");
          await client.queueRender({
            orderId,
            dpi: settings.dpi,
            formats: ["png"],
            includeBackground: settings.includeBackground,
            name: settings.name.trim(),
          });

          const startedAt = Date.now();
          for (;;) {
            await new Promise((r) => setTimeout(r, 2000));
            const { job } = await client.getRenderStatus(orderId);

            if (job.status === "failed") {
              throw new ExportError(
                job.error ?? "The render server could not produce this sheet."
              );
            }
            // The worker's own progress, mapped into the band this stage owns.
            report("rendering", 10 + (job.progress / 100) * 82, "rendering");

            if (job.status === "done") {
              for (const a of job.artifacts ?? []) {
                artifacts.push({
                  name: a.name,
                  s3Key: a.s3Key,
                  format: a.format,
                  sizeBytes: a.sizeBytes,
                });
              }
              break;
            }
            if (Date.now() - startedAt > 15 * 60_000) {
              // Something is wrong with the queue rather than with this sheet.
              throw new ExportError(
                "The render is taking longer than expected. Your design is saved — try again in a moment."
              );
            }
          }
        } else {
          const rendered: { name: string; format: "png" | "pdf"; blob: Blob }[] = [];

          // Rendering is the slow part, so it owns the bulk of the progress bar.
          const RENDER_FROM = 8;
          const RENDER_TO = 70;
          const span = RENDER_TO - RENDER_FROM;
          const units = contexts.length + (settings.includePdf ? 1 : 0);

          for (let i = 0; i < contexts.length; i++) {
            const blob = await exportPng(
              contexts[i],
              settings.dpi,
              settings.includeBackground,
              (_stage, p) =>
                report(
                  "rendering",
                  RENDER_FROM + ((i + p / 100) / units) * span,
                  "rendering"
                )
            );
            rendered.push({
              name:
                contexts.length > 1
                  ? `${base}-sheet-${i + 1}.png`
                  : `${base}.png`,
              format: "png",
              blob,
            });
          }

          if (settings.includePdf) {
            const blob = await exportPdf(
              contexts,
              {
                dpi: settings.dpi,
                cropMarks: false,
                includeBleed: false,
                includeBackground: settings.includeBackground,
              },
              (_stage, p) =>
                report(
                  "rendering",
                  RENDER_FROM + ((contexts.length + p / 100) / units) * span,
                  "rendering"
                )
            );
            rendered.push({ name: `${base}.pdf`, format: "pdf", blob });
          }

          // ---- 4. upload the production files ---------------------------------
          report("encoding", 72, "uploading");
          const { uploads } = await client.presignArtifacts(
            orderId,
            rendered.map((r) => ({ name: r.name, format: r.format }))
          );

          // The upload owns 72%..92% of the bar. It used to move only once per
          // finished file — with a single sheet that meant not at all, for however
          // many minutes the transfer took.
          const UPLOAD_FROM = 72;
          const UPLOAD_SPAN = 20;
          const totalBytes = rendered.reduce((n, r) => n + r.blob.size, 0);
          let uploadedBytes = 0;
          const startedAt = Date.now();

          for (let i = 0; i < uploads.length; i++) {
            const upload = uploads[i];
            const file = rendered.find((r) => r.name === upload.name);
            if (!file) continue;

            const before = uploadedBytes;
            await client.uploadArtifact(upload, file.blob, (sent) => {
              const done = before + sent;
              const seconds = (Date.now() - startedAt) / 1000;
              setState((s) => ({
                ...s,
                stage: "uploading",
                progress: Math.round(
                  UPLOAD_FROM + (done / Math.max(1, totalBytes)) * UPLOAD_SPAN
                ),
                transfer: {
                  sentBytes: done,
                  totalBytes,
                  // Averaged over the whole transfer: a per-tick rate on a
                  // wobbly connection jumps around too much to read.
                  bytesPerSecond: seconds > 0.5 ? done / seconds : 0,
                },
              }));
            });

            uploadedBytes += file.blob.size;
            artifacts.push({
              name: upload.name,
              s3Key: upload.s3Key,
              format: upload.format,
              sizeBytes: file.blob.size,
            });
          }
        }

        // ---- 5. create the cart item ---------------------------------------
        setState((s) => ({ ...s, transfer: null }));
        report("encoding", 94, "finalizing");
        const { cartItem } = await client.finalize({
          orderId,
          name: settings.name.trim(),
          quantity: settings.quantity,
          agreedToTerms: settings.agreedToTerms,
          artifacts,
        });

        report("done", 100, "done");
        setState({ stage: "done", progress: 100, error: null, cartItem, transfer: null });
        setTimeout(() => store.removeExportJob(job.id), 3000);

        // ---- 6. hand the line item to the storefront ------------------------
        postToParent({
          type: "gangsheet:add-to-cart",
          version: 1,
          sessionId: client.sessionId,
          cartItem,
        });

        return cartItem;
      } catch (err) {
        const message =
          err instanceof ExportError
            ? `${err.message}${err.suggestion ? ` ${err.suggestion}` : ""}`
            : err instanceof GangSheetApiError
              ? err.message
              : "Adding to cart failed unexpectedly.";

        store.upsertExportJob({ ...job, stage: "error", progress: 0, error: message });
        setTimeout(() => store.removeExportJob(job.id), 8000);
        setState({ stage: "error", progress: 0, error: message, cartItem: null, transfer: null });
        postToParent({ type: "gangsheet:error", message });
        return null;
      }
    },
    [client, flush]
  );

  const reset = useCallback(
    () => setState({ stage: "idle", progress: 0, error: null, cartItem: null, transfer: null }),
    []
  );

  return { ...state, run, reset, busy: !["idle", "done", "error"].includes(state.stage) };
}
