"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  GangSheetApiError,
  GangSheetClient,
  type ApiAsset,
} from "@/lib/api/gangSheetClient";
import {
  announceReady,
  isApiDriven,
  postToParent,
  readEmbedContext,
} from "@/lib/embed";
import { useBuilder } from "@/lib/store";
import type { LibraryAsset } from "@/lib/types";

// The API-mode counterpart to usePersistence().
//
// When the builder is opened with ?session=&token= it stops using localStorage
// as its system of record and syncs with the server instead: load on mount,
// debounced autosave on change, and asset bytes pushed to S3 as they appear.
//
// With no session parameters this hook does nothing at all, which is what keeps
// the standalone builder byte-for-byte unchanged.

const AUTOSAVE_DEBOUNCE_MS = 1200;

export type SyncStatus = "idle" | "loading" | "saving" | "saved" | "error";

/** S3 layout is deterministic, so the key never has to be round-tripped. */
function assetKey(sessionId: string, assetId: string): string {
  return `gang-sheets/${sessionId}/assets/${assetId}`;
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

function dataUrlToBlob(dataUrl: string): Promise<Blob> {
  return fetch(dataUrl).then((r) => r.blob());
}

/**
 * Server asset → builder asset.
 *
 * The bytes are inlined as a data URL rather than left as a presigned S3 URL on
 * purpose: export draws every image onto a canvas, and a cross-origin image
 * taints it, which would make toBlob() throw. This is the same approach
 * lib/gallery.ts already takes for the signed-in gallery.
 */
async function toLibraryAsset(a: ApiAsset): Promise<LibraryAsset | null> {
  if (!a.url) return null;
  try {
    const res = await fetch(a.url);
    if (!res.ok) return null;
    return {
      id: a.id,
      name: a.name,
      src: await blobToDataUrl(await res.blob()),
      naturalWidth: a.naturalWidth,
      naturalHeight: a.naturalHeight,
      sizeBytes: a.sizeBytes,
      mimeType: a.mimeType,
      createdAt: a.createdAt,
      dpi: a.dpi,
      bgRemoved: a.bgRemoved,
      upscaled: a.upscaled,
      cropped: a.cropped,
      textRemoved: a.textRemoved,
    };
  } catch {
    return null;
  }
}

export interface GangSheetSessionState {
  /** True when this builder load is bound to a server session. */
  active: boolean;
  client: GangSheetClient | null;
  status: SyncStatus;
  error: string | null;
  /** Force an immediate save (used before finalize). */
  flush: () => Promise<void>;
}

export function useGangSheetSession(): GangSheetSessionState {
  const [status, setStatus] = useState<SyncStatus>("idle");
  const [error, setError] = useState<string | null>(null);

  const clientRef = useRef<GangSheetClient | null>(null);
  const loadedRef = useRef(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastRef = useRef<{ sheets: unknown; assets: unknown }>({
    sheets: null,
    assets: null,
  });
  /** Asset ids whose bytes are already in this session's S3 prefix. */
  const uploadedRef = useRef<Set<string>>(new Set());
  const savingRef = useRef(false);
  /** Set once the server state is in the store. Autosave stays off until then. */
  const hydratedRef = useRef(false);

  const active = isApiDriven();

  if (active && !clientRef.current) {
    const ctx = readEmbedContext();
    clientRef.current = new GangSheetClient({
      sessionId: ctx.sessionId,
      token: ctx.token,
    });
  }

  // ---- push local state to the server -------------------------------------
  const save = useCallback(async () => {
    const client = clientRef.current;
    if (!client || savingRef.current) return;

    const state = useBuilder.getState();
    savingRef.current = true;
    setStatus("saving");

    try {
      // 1. Upload any asset the server has not seen yet. Sequential on purpose:
      //    a shopper dropping 30 files at once should not open 30 sockets.
      for (const asset of state.assets) {
        if (uploadedRef.current.has(asset.id)) continue;
        if (!asset.src.startsWith("data:")) continue; // nothing to upload
        try {
          await client.uploadAsset(asset.id, await dataUrlToBlob(asset.src), {
            name: asset.name,
            naturalWidth: asset.naturalWidth,
            naturalHeight: asset.naturalHeight,
            dpi: asset.dpi,
            bgRemoved: asset.bgRemoved,
            upscaled: asset.upscaled,
            cropped: asset.cropped,
            textRemoved: asset.textRemoved,
          });
          uploadedRef.current.add(asset.id);
        } catch (err) {
          console.error("[gangsheet] asset upload failed:", asset.name, err);
          // Keep going: one bad file should not stall the whole save. The
          // finalize step re-checks that every referenced file exists.
        }
      }

      // 2. Persist the document. Assets go up as metadata only — the bytes are
      //    already in S3, and a data URL would blow past the state size limit.
      await client.saveState(
        {
          sheets: state.sheets,
          assets: state.assets.map((a) => ({
            id: a.id,
            name: a.name,
            s3Key: assetKey(client.sessionId, a.id),
            mimeType: a.mimeType,
            naturalWidth: a.naturalWidth,
            naturalHeight: a.naturalHeight,
            sizeBytes: a.sizeBytes,
            createdAt: a.createdAt,
            dpi: a.dpi,
            bgRemoved: a.bgRemoved,
            upscaled: a.upscaled,
            cropped: a.cropped,
            textRemoved: a.textRemoved,
          })),
        },
        // Single editing surface, so a stale-revision rejection would be noise.
        { guard: false }
      );

      setStatus("saved");
      setError(null);

      postToParent({
        type: "gangsheet:state-changed",
        sessionId: client.sessionId,
        revision: client.currentRevision,
        sheetCount: state.sheets.length,
        designCount: state.sheets.reduce(
          (n, sh) => n + sh.elements.filter((e) => e.visible).length,
          0
        ),
      });
    } catch (err) {
      const message =
        err instanceof GangSheetApiError
          ? err.message
          : "Could not save your gang sheet. Check your connection.";
      setStatus("error");
      setError(message);
      // Surface it once rather than on every retry — the toast helper already
      // de-duplicates visually by auto-dismissing.
      useBuilder.getState().pushToast("error", message);
    } finally {
      savingRef.current = false;
    }
  }, []);

  // ---- load the session on mount ------------------------------------------
  //
  // Deliberately NOT cancellable. React 18 StrictMode mounts effects twice in
  // development: the first pass would set `cancelled` in its cleanup, and the
  // second would bail on `loadedRef`, so the load would abort mid-flight —
  // leaving the builder empty and letting autosave overwrite the shopper's
  // stored sheet with that empty state. `loadedRef` alone guarantees the fetch
  // runs exactly once per hook instance, and the work is idempotent (it hydrates
  // a global store), so there is nothing to cancel. React 18 no longer warns
  // about setState after unmount.
  useEffect(() => {
    if (!active || loadedRef.current) return;
    loadedRef.current = true;

    const client = clientRef.current;
    if (!client) return;

    void (async () => {
      setStatus("loading");
      try {
        const session = await client.getSession();

        const assets = (
          await Promise.all(session.assets.map(toLibraryAsset))
        ).filter((a): a is LibraryAsset => a !== null);

        // Everything already on the server is, by definition, uploaded.
        for (const a of session.assets) uploadedRef.current.add(a.id);

        const store = useBuilder.getState();
        // Bind the product FIRST: it decides the roll width and the legal
        // heights, and setProduct re-pins any sheet that disagrees. Doing it
        // after loadProject would briefly render the sheet at the wrong width.
        if (session.product) store.setProduct(session.product);
        // Printed on the identification strip above every exported sheet.
        store.setCustomerName(session.externalCustomerName);
        store.setServerRender(session.serverRender ?? "off");

        // loadProject() is the store's own restore path — same one the
        // localStorage and .json flows use. No new state handling here.
        if (session.sheets.length > 0) {
          store.loadProject(session.sheets, assets);
        } else if (assets.length > 0) {
          store.addAssets(assets);
        }
        // loadProject replaces the sheets wholesale, so re-apply the product to
        // correct anything the stored state got wrong (e.g. a height the admin
        // has since removed from the catalogue).
        if (session.product) useBuilder.getState().setProduct(session.product);

        if (session.quantity) store.setQuantity(session.quantity);

        // Seed the change detector so the restore does not trigger a save,
        // then open the autosave gate.
        const s = useBuilder.getState();
        lastRef.current = { sheets: s.sheets, assets: s.assets };
        hydratedRef.current = true;

        setStatus("saved");
        announceReady(session.id);
      } catch (err) {
        const message =
          err instanceof GangSheetApiError
            ? err.message
            : "Could not open this gang sheet session.";
        setStatus("error");
        setError(message);
        useBuilder.getState().pushToast("error", message);
        postToParent({
          type: "gangsheet:error",
          message,
          code: err instanceof GangSheetApiError ? err.code : undefined,
        });
      }
    })();
  }, [active]);

  // ---- debounced autosave --------------------------------------------------
  useEffect(() => {
    if (!active) return;

    const unsub = useBuilder.subscribe((state) => {
      // Until the server state is in the store, anything we see here is the
      // builder's own empty initial state — saving it would overwrite the
      // shopper's stored sheet with a blank one.
      if (!hydratedRef.current) return;
      if (
        state.sheets === lastRef.current.sheets &&
        state.assets === lastRef.current.assets
      ) {
        return; // view/UI state changed, not the document
      }
      lastRef.current = { sheets: state.sheets, assets: state.assets };
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => void save(), AUTOSAVE_DEBOUNCE_MS);
    });

    return () => {
      unsub();
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, [active, save]);

  /** Save immediately, skipping the debounce. Called before finalizing. */
  const flush = useCallback(async () => {
    if (!active) return;
    if (timerRef.current) clearTimeout(timerRef.current);
    await save();
  }, [active, save]);

  return { active, client: clientRef.current, status, error, flush };
}
