"use client";

import { useEffect, useMemo, useState } from "react";
import { useAddToCart } from "@/hooks/useAddToCart";
import type { PriceBreakdownDto } from "@/lib/api/gangSheetClient";
import { listenToParent, readEmbedContext } from "@/lib/embed";
import { runQualityChecks } from "@/lib/export/quality";
import { calculatePrice, formatMoney } from "@/lib/presets";
import { formatLengthFt, projectTotals } from "@/lib/sheetStats";
import { useBuilder } from "@/lib/store";
import { useGangSheetContext } from "./GangSheetSessionProvider";

// The API-mode replacement for ExportModal.
//
// It shows the same pre-flight checks and the same rights acknowledgement the
// Quality Check dialog requires today, then adds the finished sheet to the
// modfirst.com cart instead of downloading it. ExportModal is left untouched
// and still serves the standalone builder.
//
// The price shown here comes from the session's own pricing endpoint, so the
// number the shopper sees is the number the catalogue will charge — including
// any fixed per-size price set in the admin panel. The server recomputes it on
// finalize regardless; this is a quote, never the source of truth.

const DPI_CHOICES = [150, 300, 600];

/** Megabytes, to one decimal below 100 MB — enough to see the number move. */
function formatMb(bytes: number): string {
  const mb = bytes / 1_048_576;
  return `${mb >= 100 ? Math.round(mb) : mb.toFixed(1)} MB`;
}

/**
 * Time left, from the average rate so far. Omitted under ten seconds: a
 * countdown that small is noise, and it would be wrong as often as right.
 */
function remainingLabel(t: {
  sentBytes: number;
  totalBytes: number;
  bytesPerSecond: number;
}): string {
  const seconds = (t.totalBytes - t.sentBytes) / t.bytesPerSecond;
  if (!Number.isFinite(seconds) || seconds < 10) return "";
  if (seconds < 90) return ` · about ${Math.round(seconds)}s left`;
  return ` · about ${Math.round(seconds / 60)} min left`;
}

export default function AddToCartModal() {
  const { active, client, addToCartOpen, setAddToCartOpen, flush, status } =
    useGangSheetContext();

  // Editing an existing order: same flow, different wording, and finalize
  // updates the shopper's cart line instead of adding another.
  const editingOrder = active ? readEmbedContext().editingOrderId : null;

  const sheets = useBuilder((s) => s.sheets);
  const assets = useBuilder((s) => s.assets);
  const activeSheetId = useBuilder((s) => s.activeSheetId);
  const storeQuantity = useBuilder((s) => s.quantity);
  const pushToast = useBuilder((s) => s.pushToast);

  const [name, setName] = useState("");
  const [quantity, setQuantity] = useState(1);
  const [dpi, setDpi] = useState(300);
  const [includePdf, setIncludePdf] = useState(false);
  const [includeBackground, setIncludeBackground] = useState(false);
  const [agreed, setAgreed] = useState(false);

  const { run, reset, stage, progress, error, cartItem, busy, transfer } = useAddToCart(
    client,
    flush
  );

  // Seed the name from the active sheet, exactly as ExportModal does, and the
  // quantity from the session (the store holds whatever the server sent).
  useEffect(() => {
    if (addToCartOpen) {
      const sheet = sheets.find((s) => s.id === activeSheetId);
      setName((prev) => prev || sheet?.name || "");
      setQuantity(storeQuantity);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [addToCartOpen]);

  // The storefront tells us how the cart handled the item.
  useEffect(() => {
    return listenToParent((message) => {
      if (message.type === "gangsheet:cart-accepted") {
        pushToast("success", "Added to your cart.");
        if (message.redirectUrl) {
          // The loader normally navigates the parent itself; this only covers a
          // store that would rather the iframe drive it. Cross-origin writes to
          // parent.location are blocked in most cases, so a failure here is
          // expected and must not surface as an error.
          try {
            window.parent.location.href = message.redirectUrl;
          } catch {
            /* parent handles its own navigation */
          }
        }
      } else if (message.type === "gangsheet:cart-rejected") {
        pushToast(
          "error",
          message.message ?? "The store could not add this item to your cart."
        );
      }
    });
  }, [pushToast]);

  // Pre-flight across every sheet, de-duplicated by code — same as ExportModal.
  const issues = useMemo(() => {
    if (!addToCartOpen) return [];
    const all = sheets.flatMap((sh) =>
      runQualityChecks(sh.elements, assets, sh.config)
    );
    const byCode = new Map<string, (typeof all)[number]>();
    for (const i of all) {
      const prev = byCode.get(i.code);
      if (!prev || (prev.severity !== "error" && i.severity === "error")) {
        byCode.set(i.code, i);
      }
    }
    return [...byCode.values()];
  }, [addToCartOpen, sheets, assets]);

  const totals = useMemo(() => projectTotals(sheets), [sheets]);

  /**
   * The price the server will actually charge.
   *
   * This used to be calculatePrice() from lib/presets.ts, computed here in the
   * browser. That function only knows the built-in formula (area x rate, with
   * the built-in discount ladder) — it cannot see the product's own rate, its
   * quantity tiers, or the fixed per-size price an admin sets in the catalogue.
   * So a 22.5x24 sheet always quoted $7.56 no matter what the product said,
   * while finalize charged the catalogue price: the shopper was shown one
   * number and billed another.
   *
   * The session pricing endpoint runs the catalogue-aware calculation, so it is
   * asked instead of guessed.
   */
  const [serverPrice, setServerPrice] = useState<PriceBreakdownDto | null>(null);
  const [pricePending, setPricePending] = useState(false);

  useEffect(() => {
    if (!addToCartOpen || !client) return;
    let cancelled = false;
    setPricePending(true);
    // Debounced: quantity is a spinner, and the sheet list changes as the
    // shopper edits behind the dialog.
    const timer = setTimeout(async () => {
      try {
        // Price what the server holds, so the quote matches the saved sheets
        // rather than edits still sitting in the browser.
        await flush();
        const { pricing } = await client.getPricing(quantity);
        if (!cancelled) setServerPrice(pricing);
      } catch {
        // Leave the last good quote on screen; the Add to Cart response is
        // still authoritative, and submitting is not blocked by this failing.
        if (!cancelled) setServerPrice(null);
      } finally {
        if (!cancelled) setPricePending(false);
      }
    }, 300);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [addToCartOpen, client, quantity, sheets, flush]);

  /**
   * Shown while the server has not answered yet. Standalone builds (no session)
   * have no catalogue to consult and legitimately use this.
   */
  const localEstimate = useMemo(() => {
    let unit = 0;
    let discounted = 0;
    let total = 0;
    let discount = 0;
    for (const sh of sheets) {
      const p = calculatePrice(sh.config.widthIn, sh.config.heightIn, quantity);
      unit += p.unitPrice;
      discounted += p.discountedUnitPrice;
      total += p.total;
      discount = p.discount;
    }
    return { unit, discounted, total, discount };
  }, [sheets, quantity]);

  const price = serverPrice
    ? {
        unit: serverPrice.unitPrice,
        discounted: serverPrice.discountedUnitPrice,
        total: serverPrice.total,
        discount: serverPrice.discount,
      }
    : localEstimate;

  if (!active || !addToCartOpen) return null;

  const nameValid = name.trim().length > 0;
  const hasBlockingIssue = issues.some((i) => i.severity === "error");
  const canSubmit = nameValid && agreed && !hasBlockingIssue && !busy;

  const close = () => {
    if (busy) return; // never abandon a half-finished upload
    setAddToCartOpen(false);
    if (stage === "done" || stage === "error") reset();
  };

  const submit = () =>
    void run({
      name: name.trim(),
      quantity,
      dpi,
      includePdf,
      includeBackground,
      agreedToTerms: agreed,
    }).then((item) => {
      if (item) setAgreed(false);
    });

  const STAGE_LABEL: Record<string, string> = {
    saving: "Saving your design…",
    validating: "Running pre-flight checks…",
    rendering: "Rendering print files…",
    uploading: "Uploading to the print queue…",
    finalizing: "Adding to your cart…",
  };
  // Closes on the X or Cancel only — a stray click on the backdrop used to
  // discard whatever the user had set up in here.

  return (
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center bg-black/60 p-4"
      role="dialog"
      aria-modal="true"
      aria-label="Add gang sheet to cart"
    >
      <div
        className="flex max-h-[90dvh] w-full max-w-lg flex-col rounded-xl border border-surface-3 bg-surface-1 shadow-2xl"
      >
        <div className="flex items-center justify-between border-b border-surface-3 px-5 py-3.5">
          <h2 className="text-base font-semibold text-white">
            {editingOrder ? "Update your order" : "Add to cart"}
          </h2>
          <button
            type="button"
            onClick={close}
            disabled={busy}
            className="rounded p-1 text-gray-400 hover:bg-surface-3 hover:text-white disabled:opacity-30"
            aria-label="Close"
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="M18 6 6 18M6 6l12 12" /></svg>
          </button>
        </div>

        {/* ---- success state ------------------------------------------------ */}
        {stage === "done" && cartItem ? (
          <div className="space-y-4 p-5">
            <div className="flex items-start gap-3 rounded-lg border border-emerald-500/30 bg-emerald-950/30 p-4">
              <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-emerald-500/20 text-emerald-400">
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round"><path d="M20 6 9 17l-5-5" /></svg>
              </span>
              <div className="min-w-0">
                <p className="text-sm font-semibold text-emerald-200">
                  “{cartItem.name}” {editingOrder ? "was updated" : "was added to your cart"}.
                </p>
                <p className="mt-1 text-xs text-emerald-100/70">
                  Order {cartItem.orderId} · {cartItem.quantity} ×{" "}
                  {formatMoney(cartItem.unitPrice)} ={" "}
                  {formatMoney(cartItem.totalPrice)}
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={close}
              className="w-full rounded bg-accent px-4 py-2 text-sm font-semibold text-black hover:bg-accent-hover"
            >
              Continue
            </button>
          </div>
        ) : (
          <>
            <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4 sm:p-5">
              {/* name */}
              <div>
                <label className="mb-1.5 block text-xs font-semibold uppercase tracking-wide text-gray-400">
                  Sheet name <span className="text-red-400">*</span>
                </label>
                <input
                  type="text"
                  value={name}
                  autoFocus
                  disabled={busy}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="e.g. Spring Tees — Batch 12"
                  className={`w-full rounded border bg-surface-2 px-3 py-2 text-sm text-gray-100 outline-none placeholder:text-gray-600 disabled:opacity-50 ${
                    nameValid
                      ? "border-surface-3 focus:border-accent"
                      : "border-red-500/50 focus:border-red-500"
                  }`}
                />
                {!nameValid && (
                  <p className="mt-1 text-[11px] text-red-400">
                    Give this gang sheet a name so you can find it on your order.
                  </p>
                )}
              </div>

              {/* quantity + dpi */}
              <div className="flex items-start justify-between gap-4">
                <div>
                  <span className="mb-1.5 block text-xs font-semibold uppercase tracking-wide text-gray-400">
                    Quantity
                  </span>
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      disabled={busy || quantity <= 1}
                      onClick={() => setQuantity((q) => Math.max(1, q - 1))}
                      className="h-8 w-8 rounded border border-surface-3 text-gray-300 hover:bg-surface-3 disabled:opacity-30"
                      aria-label="Decrease quantity"
                    >
                      −
                    </button>
                    <input
                      type="number"
                      min={1}
                      max={999}
                      value={quantity}
                      disabled={busy}
                      onChange={(e) =>
                        setQuantity(
                          Math.max(1, Math.min(999, parseInt(e.target.value, 10) || 1))
                        )
                      }
                      className="h-8 w-16 rounded border border-surface-3 bg-surface-2 text-center text-sm tabular-nums text-gray-100 outline-none focus:border-accent"
                    />
                    <button
                      type="button"
                      disabled={busy || quantity >= 999}
                      onClick={() => setQuantity((q) => Math.min(999, q + 1))}
                      className="h-8 w-8 rounded border border-surface-3 text-gray-300 hover:bg-surface-3 disabled:opacity-30"
                      aria-label="Increase quantity"
                    >
                      +
                    </button>
                  </div>
                </div>
                <div>
                  <span className="mb-1.5 block text-xs font-semibold uppercase tracking-wide text-gray-400">
                    Print resolution
                  </span>
                  <div className="flex overflow-hidden rounded border border-surface-3">
                    {DPI_CHOICES.map((d) => (
                      <button
                        key={d}
                        type="button"
                        disabled={busy}
                        onClick={() => setDpi(d)}
                        className={`px-2.5 py-1.5 text-xs disabled:opacity-50 ${
                          dpi === d ? "bg-surface-3 text-accent" : "text-gray-400 hover:bg-surface-2 hover:text-gray-100"
                        }`}
                      >
                        {d}
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              {/* options */}
              <div className="flex flex-wrap gap-4">
                <label className="flex cursor-pointer items-center gap-2 text-xs text-gray-300">
                  <input
                    type="checkbox"
                    checked={includePdf}
                    disabled={busy}
                    onChange={(e) => setIncludePdf(e.target.checked)}
                    className="h-3.5 w-3.5 accent-accent"
                  />
                  Attach a PDF proof
                </label>
                <label className="flex cursor-pointer items-center gap-2 text-xs text-gray-300">
                  <input
                    type="checkbox"
                    checked={includeBackground}
                    disabled={busy}
                    onChange={(e) => setIncludeBackground(e.target.checked)}
                    className="h-3.5 w-3.5 accent-accent"
                  />
                  Print the background colour
                </label>
              </div>

              {/* order summary */}
              <div className="space-y-1.5 rounded-lg bg-surface-2 p-3 text-xs">
                <div className="flex justify-between">
                  <span className="text-gray-400">Sheets</span>
                  <span className="tabular-nums text-gray-100">
                    {totals.sheetCount} × 22.5″ ·{" "}
                    {formatLengthFt(totals.printLengthIn)} total
                  </span>
                </div>
                <div className="flex justify-between">
                  <span className="text-gray-400">Designs</span>
                  <span className="tabular-nums text-gray-100">
                    {/* `images` counts distinct image assets only, so on a
                        text-only sheet it is legitimately zero — say nothing
                        rather than reporting "0 unique". */}
                    {totals.copies} placed
                    {totals.images > 0 &&
                      ` · ${totals.images} unique image${totals.images === 1 ? "" : "s"}`}
                  </span>
                </div>
                <div className="flex justify-between">
                  <span className="text-gray-400">Price per set</span>
                  {/* Dimmed while the catalogue price is being fetched, so a
                      figure that is about to change does not read as final. */}
                  <span
                    className={`tabular-nums text-gray-100 transition-opacity ${
                      pricePending ? "opacity-50" : ""
                    }`}
                  >
                    {price.discount > 0 ? (
                      <>
                        <span className="mr-1.5 text-gray-500 line-through">
                          {formatMoney(price.unit)}
                        </span>
                        {formatMoney(price.discounted)}
                      </>
                    ) : (
                      formatMoney(price.unit)
                    )}
                  </span>
                </div>
                {price.discount > 0 && (
                  <div className="flex justify-between text-emerald-400">
                    <span>Quantity discount</span>
                    <span className="tabular-nums">
                      −{Math.round(price.discount * 100)}%
                    </span>
                  </div>
                )}
                <div className="flex justify-between border-t border-surface-3 pt-1.5 text-sm font-semibold">
                  <span className="text-gray-200">Total</span>
                  <span className="tabular-nums text-white">
                    {formatMoney(price.total)}
                  </span>
                </div>
              </div>

              {/* pre-flight */}
              {issues.length > 0 && (
                <div className="space-y-1.5">
                  <span className="block text-xs font-semibold uppercase tracking-wide text-gray-400">
                    Pre-flight checks
                  </span>
                  {issues.map((issue) => (
                    <div
                      key={issue.code}
                      className={`flex items-start gap-2 rounded border px-2.5 py-1.5 text-xs ${
                        issue.severity === "error"
                          ? "border-red-500/40 bg-red-950/40 text-red-300"
                          : "border-amber-500/40 bg-amber-950/40 text-amber-200"
                      }`}
                    >
                      <span>{issue.severity === "error" ? "✕" : "⚠"}</span>
                      {issue.message}
                    </div>
                  ))}
                </div>
              )}

              {/* rights acknowledgement — the same wording as Quality Check */}
              <label className="flex cursor-pointer items-start gap-2.5 rounded-lg border border-surface-3 bg-surface-2 p-3 text-xs leading-relaxed text-gray-300">
                <input
                  type="checkbox"
                  checked={agreed}
                  disabled={busy}
                  onChange={(e) => setAgreed(e.target.checked)}
                  className="mt-0.5 h-4 w-4 shrink-0 accent-accent"
                />
                <span>
                  By checking this box, you confirm that you own or have full
                  rights to use this artwork. You also acknowledge that the
                  uploaded images are correct and that the printer is not
                  responsible for any differences in color, print quality, or
                  artwork quality.
                </span>
              </label>

              {/* progress */}
              {busy && (
                <div className="rounded-lg bg-surface-2 p-3">
                  <div className="mb-1.5 flex justify-between text-xs">
                    <span className="text-gray-200">
                      {STAGE_LABEL[stage] ?? "Working…"}
                    </span>
                    <span className="tabular-nums text-gray-400">{progress}%</span>
                  </div>
                  <div className="h-1.5 overflow-hidden rounded-full bg-surface-3">
                    <div
                      className="h-full rounded-full bg-accent transition-all"
                      style={{ width: `${progress}%` }}
                    />
                  </div>
                  {/* The print file leaves on the shopper's own uplink and can
                      take minutes. Megabytes and a rate show it is moving; the
                      percentage alone looked stuck. */}
                  {transfer && transfer.totalBytes > 0 && (
                    <p className="mt-1.5 text-[11px] tabular-nums text-gray-500">
                      {formatMb(transfer.sentBytes)} of {formatMb(transfer.totalBytes)}
                      {transfer.bytesPerSecond > 0 && (
                        <>
                          {" · "}
                          {formatMb(transfer.bytesPerSecond)}/s
                          {remainingLabel(transfer)}
                        </>
                      )}
                    </p>
                  )}
                </div>
              )}

              {error && (
                <div className="rounded border border-red-500/40 bg-red-950/40 px-3 py-2 text-xs text-red-300">
                  {error}
                </div>
              )}

              {status === "error" && !error && (
                <div className="rounded border border-amber-500/40 bg-amber-950/40 px-3 py-2 text-xs text-amber-200">
                  Your latest changes could not be saved to the server. Adding to
                  cart may use an older version of this sheet.
                </div>
              )}
            </div>

            <div className="flex items-center justify-end gap-2 border-t border-surface-3 px-5 py-3.5">
              <button
                type="button"
                onClick={close}
                disabled={busy}
                className="rounded px-3 py-1.5 text-sm text-gray-300 hover:bg-surface-3 disabled:opacity-30"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={!canSubmit}
                onClick={submit}
                className="flex items-center gap-1.5 rounded bg-accent px-4 py-1.5 text-sm font-semibold text-black transition-colors hover:bg-accent-hover disabled:cursor-not-allowed disabled:opacity-40"
              >
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="9" cy="21" r="1" /><circle cx="20" cy="21" r="1" /><path d="M1 1h4l2.68 13.39a2 2 0 0 0 2 1.61h9.72a2 2 0 0 0 2-1.61L23 6H6" /></svg>
                {busy
                  ? editingOrder
                    ? "Updating…"
                    : "Adding…"
                  : `${editingOrder ? "Update order" : "Add to cart"} · ${formatMoney(price.total)}`}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
