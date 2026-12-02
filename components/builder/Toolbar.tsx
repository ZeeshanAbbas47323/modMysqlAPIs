"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { useAuth } from "@/hooks/useAuth";
import { useExport } from "@/hooks/useExport";
import { usePersistence } from "@/hooks/usePersistence";
import { isDownloadOnlyProduct } from "@/lib/productModes";
import { useBuilder } from "@/lib/store";
import { signOut } from "@/lib/auth-client";
import type { Unit } from "@/lib/types";
import { readEmbedContext } from "@/lib/embed";
import { useGangSheetContext } from "./GangSheetSessionProvider";

function ToolButton({
  label,
  onClick,
  disabled,
  active,
  title,
  children,
}: {
  label?: string;
  onClick: () => void;
  disabled?: boolean;
  active?: boolean;
  title: string;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      title={title}
      aria-label={title}
      className={`flex h-9 min-w-9 shrink-0 items-center justify-center gap-1 rounded px-2 text-sm transition-colors sm:h-8 sm:min-w-8 sm:px-1.5
        ${active ? "bg-surface-3 text-accent" : "text-gray-400 hover:bg-surface-2 hover:text-gray-100"}
        disabled:cursor-not-allowed disabled:opacity-35`}
    >
      {children}
      {label && <span className="text-xs">{label}</span>}
    </button>
  );
}

/**
 * One entry of the secondary toolbar. Rendered as a compact icon button on
 * desktop and as a full-width labelled row inside the mobile "More" sheet, so
 * every desktop control stays reachable on a phone.
 */
function MenuItem({
  title,
  short,
  icon,
  onClick,
  disabled,
  active,
  compact,
}: {
  title: string;
  /** Shorter caption for the two-column mobile sheet. */
  short?: string;
  icon: React.ReactNode;
  onClick: () => void;
  disabled?: boolean;
  active?: boolean;
  compact: boolean;
}) {
  if (compact) {
    return (
      <ToolButton title={title} onClick={onClick} disabled={disabled} active={active}>
        {icon}
      </ToolButton>
    );
  }
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className={`flex h-11 items-center gap-2.5 rounded-lg border px-3 text-xs font-medium transition-colors disabled:opacity-35 ${
        active
          ? "border-accent/60 bg-accent/10 text-accent"
          : "border-surface-3 text-gray-200 active:bg-surface-3"
      }`}
    >
      {icon}
      <span className="truncate">{short ?? title}</span>
    </button>
  );
}

const Divider = () => (
  <div className="mx-1 hidden h-5 w-px shrink-0 bg-surface-3 lg:block" />
);

const Icon = {
  newProject: (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" /><path d="M14 2v6h6M12 11v6M9 14h6" /></svg>
  ),
  save: (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z" /><path d="M17 21v-8H7v8M7 3v5h8" /></svg>
  ),
  load: (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" /></svg>
  ),
  undo: (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M3 7v6h6" /><path d="M21 17a9 9 0 0 0-9-9 9 9 0 0 0-6 2.3L3 13" /></svg>
  ),
  redo: (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M21 7v6h-6" /><path d="M3 17a9 9 0 0 1 9-9 9 9 0 0 1 6 2.3l3 2.7" /></svg>
  ),
  minus: (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="M5 12h14" /></svg>
  ),
  plus: (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="M12 5v14M5 12h14" /></svg>
  ),
  snap: (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="M12 3v18M3 12h18" strokeDasharray="3 3" /></svg>
  ),
  grid: (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><rect x="3" y="3" width="18" height="18" rx="1" /><path d="M9 3v18M15 3v18M3 9h18M3 15h18" /></svg>
  ),
  duplicate: (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><rect x="9" y="9" width="13" height="13" rx="2" /><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" /></svg>
  ),
  trash: (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M3 6h18M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2m3 0v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6" /></svg>
  ),
  help: (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="10" /><path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3" /><path d="M12 17h.01" /></svg>
  ),
  history: (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M3 3v5h5" /><path d="M3.05 13A9 9 0 1 0 6 5.3L3 8" /><path d="M12 7v5l4 2" /></svg>
  ),
  signIn: (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4" /><path d="M10 17l5-5-5-5" /><path d="M15 12H3" /></svg>
  ),
  reset: (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M3 12a9 9 0 1 0 9-9 9 9 0 0 0-6.7 3" /><path d="M3 3v5h5" /></svg>
  ),
  cart: (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="9" cy="21" r="1" /><circle cx="20" cy="21" r="1" /><path d="M1 1h4l2.68 13.39a2 2 0 0 0 2 1.61h9.72a2 2 0 0 0 2-1.61L23 6H6" /></svg>
  ),
  export: (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" /><path d="m7 10 5 5 5-5" /><path d="M12 15V3" /></svg>
  ),
  more: (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><circle cx="5" cy="12" r="1.6" /><circle cx="12" cy="12" r="1.6" /><circle cx="19" cy="12" r="1.6" /></svg>
  ),
};

const aspectIcon = (locked: boolean) => (
  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <rect x="3" y="11" width="18" height="11" rx="2" />
    {locked ? <path d="M7 11V7a5 5 0 0 1 10 0v4" /> : <path d="M7 11V7a5 5 0 0 1 9.9-1" />}
  </svg>
);

export default function Toolbar() {
  const canUndo = useBuilder((s) => s.past.length > 0);
  const canRedo = useBuilder((s) => s.future.length > 0);
  const undo = useBuilder((s) => s.undo);
  const redo = useBuilder((s) => s.redo);
  const zoom = useBuilder((s) => s.zoom);
  const requestZoom = useBuilder((s) => s.requestZoom);
  const requestFit = useBuilder((s) => s.requestFit);
  const unit = useBuilder((s) => s.unit);
  const setUnit = useBuilder((s) => s.setUnit);
  const aspectLock = useBuilder((s) => s.aspectLock);
  const setAspectLock = useBuilder((s) => s.setAspectLock);
  const sheet = useBuilder((s) => s.sheet);
  const setSheet = useBuilder((s) => s.setSheet);
  const hasSelection = useBuilder((s) => s.selectedIds.length > 0);
  const duplicateSelected = useBuilder((s) => s.duplicateSelected);
  const deleteSelected = useBuilder((s) => s.deleteSelected);
  const setShowShortcuts = useBuilder((s) => s.setShowShortcuts);
  const setShowQualityCheck = useBuilder((s) => s.setShowQualityCheck);
  const setShowExportHistory = useBuilder((s) => s.setShowExportHistory);
  const setShowAuthModal = useBuilder((s) => s.setShowAuthModal);
  // Some products are built through the API and downloaded, never carted.
  const downloadOnly = useBuilder((s) => isDownloadOnlyProduct(s.product?.slug));
  const productDpi = useBuilder((s) => s.product?.dpi);
  const activeSheetName = useBuilder(
    (s) => s.sheets.find((sh) => sh.id === s.activeSheetId)?.name
  );
  const { runExport } = useExport();
  const [exporting, setExporting] = useState(false);

  /**
   * One click, one file.
   *
   * The sheet arrived from the auto-build API already finished, so there is
   * nothing left for the shopper to decide: no format to pick, no layout to
   * check. The settings below are the production defaults — PNG at the
   * product's own DPI, transparent, no crop marks.
   *
   * This deliberately skips the Quality Check dialog, and with it the rights
   * acknowledgement that the standalone builder asks for. That gate has to be
   * covered wherever this product is sold instead.
   */
  const exportNow = async () => {
    if (exporting) return;
    setExporting(true);
    try {
      await runExport({
        format: "png",
        dpi: productDpi ?? 300,
        cropMarks: false,
        includeBleed: false,
        // Production files stay transparent; the background is a preview aid.
        includeBackground: false,
        name: activeSheetName?.trim() || "gangsheet",
      });
    } finally {
      setExporting(false);
    }
  };
  const { configured: authConfigured, email } = useAuth();
  // NEW: when the builder is opened from modfirst.com it runs API-driven and the
  // Export button becomes Add to Cart. Standalone loads leave this false and the
  // toolbar behaves exactly as before.
  const {
    active: apiDriven,
    setAddToCartOpen,
    status: syncStatus,
  } = useGangSheetContext();
  // Set when the shopper arrived via editUrl — the button updates their
  // existing cart line rather than adding a second one.
  const editingOrder = apiDriven ? readEmbedContext().editingOrderId : null;
  const resetProject = useBuilder((s) => s.resetProject);
  const { saveProject, loadProjectFile } = usePersistence();
  const fileRef = useRef<HTMLInputElement>(null);

  // Below `md` the secondary controls live in this sheet instead of the row.
  const [moreOpen, setMoreOpen] = useState(false);
  useEffect(() => {
    if (!moreOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMoreOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [moreOpen]);

  // NEW CHANGE: full builder reset — clears sheets, images, settings, history,
  // and the saved localStorage project, after explicit confirmation.
  const handleReset = () => {
    if (
      confirm(
        "Reset the builder? This clears your sheets and layout. Your uploaded images are kept. This cannot be undone."
      )
    ) {
      // No clearLocal() here: wiping localStorage would take the image library
      // with it, and reset is only meant to clear the sheets. Autosave writes
      // the emptied sheets (with the assets intact) straight after.
      resetProject();
    }
  };

  /** Everything that collapses into the "More" sheet on small screens. */
  const secondary = (compact: boolean) => {
    const close = () => setMoreOpen(false);
    const run = (fn: () => void) => () => {
      fn();
      if (!compact) close();
    };
    return (
      <>
        <MenuItem compact={compact} title="New project" icon={Icon.newProject} onClick={run(handleReset)} />
        <MenuItem compact={compact} title="Save project (download)" short="Save project" icon={Icon.save} onClick={run(saveProject)} />
        <MenuItem compact={compact} title="Load project" icon={Icon.load} onClick={run(() => fileRef.current?.click())} />
        <Divider />
        <MenuItem
          compact={compact}
          title={aspectLock ? "Aspect ratio locked" : "Aspect ratio unlocked"}
          short="Aspect ratio"
          icon={aspectIcon(aspectLock)}
          active={aspectLock}
          onClick={() => setAspectLock(!aspectLock)}
        />
        <MenuItem
          compact={compact}
          title="Snap to edges & centers"
          short="Snap to edges"
          icon={Icon.snap}
          active={sheet.snapToEdges}
          onClick={() => setSheet({ snapToEdges: !sheet.snapToEdges })}
        />
        <MenuItem
          compact={compact}
          title="Snap to grid"
          icon={Icon.grid}
          active={sheet.snapToGrid}
          onClick={() => setSheet({ snapToGrid: !sheet.snapToGrid })}
        />
        <Divider />
        <MenuItem
          compact={compact}
          title="Duplicate selection"
          short="Duplicate"
          icon={Icon.duplicate}
          disabled={!hasSelection}
          onClick={run(duplicateSelected)}
        />
        <MenuItem
          compact={compact}
          title="Delete selection"
          short="Delete"
          icon={Icon.trash}
          disabled={!hasSelection}
          onClick={run(deleteSelected)}
        />
        <Divider />
        <MenuItem
          compact={compact}
          title="Keyboard shortcuts"
          short="Shortcuts"
          icon={Icon.help}
          onClick={run(() => setShowShortcuts(true))}
        />
        <MenuItem
          compact={compact}
          title="Export history (last 7 days)"
          short="Export history"
          icon={Icon.history}
          onClick={run(() => setShowExportHistory(true))}
        />
      </>
    );
  };

  const unitSelect = (
    <select
      value={unit}
      onChange={(e) => setUnit(e.target.value as Unit)}
      title="Measurement unit"
      aria-label="Measurement unit"
      className="h-9 shrink-0 rounded border border-surface-3 bg-surface-2 px-1.5 text-xs text-gray-200 outline-none focus:border-accent sm:h-8"
    >
      <option value="in">inches</option>
      <option value="cm">cm</option>
      <option value="px">px</option>
    </select>
  );

  const accountButton = authConfigured ? (
    email ? (
      <button
        type="button"
        onClick={() => {
          if (confirm(`Signed in as ${email}. Sign out?`)) void signOut();
        }}
        title={`Signed in as ${email} — click to sign out`}
        className="flex h-9 shrink-0 items-center gap-1.5 rounded px-2 text-xs text-gray-300 hover:bg-surface-3 sm:h-8"
      >
        <span className="flex h-5 w-5 items-center justify-center rounded-full bg-accent text-[10px] font-bold uppercase text-black">
          {email[0]}
        </span>
        <span className="hidden max-w-[120px] truncate xl:inline">{email}</span>
      </button>
    ) : (
      <ToolButton title="Sign in" onClick={() => setShowAuthModal(true)}>
        {Icon.signIn}
        <span className="hidden text-xs sm:inline">Sign in</span>
      </ToolButton>
    )
  ) : null;

  // Download-only products export straight to a file, even when the builder
  // was opened from the storefront.
  const primaryCta = downloadOnly ? (
    <button
      type="button"
      onClick={() => void exportNow()}
      disabled={exporting}
      className="flex h-9 shrink-0 items-center gap-1.5 rounded bg-accent px-3 text-xs font-semibold text-black transition-colors hover:bg-accent-hover disabled:cursor-not-allowed disabled:opacity-60 sm:h-8"
    >
      {Icon.export}
      <span className="hidden sm:inline">
        {exporting ? "Exporting…" : "Export"}
      </span>
    </button>
  ) : apiDriven ? (
    <button
      type="button"
      onClick={() => setAddToCartOpen(true)}
      className="flex h-9 shrink-0 items-center gap-1.5 rounded bg-accent px-3 text-xs font-semibold text-black transition-colors hover:bg-accent-hover sm:h-8"
    >
      {Icon.cart}
      <span className="hidden sm:inline">
        {editingOrder ? "Update order" : "Add to Cart"}
      </span>
    </button>
  ) : (
    <button
      type="button"
      onClick={() => setShowQualityCheck(true)}
      className="flex h-9 shrink-0 items-center gap-1.5 rounded bg-accent px-3 text-xs font-semibold text-black transition-colors hover:bg-accent-hover sm:h-8"
    >
      {Icon.export}
      <span className="hidden sm:inline">Export</span>
    </button>
  );

  return (
    <div className="relative z-30 flex h-12 shrink-0 items-center gap-1 border-b border-surface-3 bg-surface-1 px-2 sm:px-3">
      <span className="mr-1 hidden select-none whitespace-nowrap text-sm font-semibold tracking-tight text-white sm:inline lg:mr-2">
        Gangsheet Builder{" "}
        <span className="hidden font-normal text-gray-400 xl:inline">
          by ModFirst
        </span>
      </span>
      <span className="mr-1 select-none text-sm font-semibold tracking-tight text-white sm:hidden">
        GS
      </span>

      <Divider />

      {/* Undo/redo and zoom stay on the row at every width — they are the
          controls a touch user reaches for constantly. */}
      <ToolButton title="Undo (Ctrl+Z)" onClick={undo} disabled={!canUndo}>
        {Icon.undo}
      </ToolButton>
      <ToolButton title="Redo (Ctrl+Y)" onClick={redo} disabled={!canRedo}>
        {Icon.redo}
      </ToolButton>

      <Divider />

      <ToolButton title="Zoom out (Ctrl+-)" onClick={() => requestZoom(1 / 1.25)}>
        {Icon.minus}
      </ToolButton>
      <button
        type="button"
        onClick={requestFit}
        title="Fit sheet to view (Ctrl+0)"
        className="h-9 min-w-14 shrink-0 rounded px-1 text-xs tabular-nums text-gray-300 hover:bg-surface-3 sm:h-8"
      >
        {Math.round(zoom * 100)}%
      </button>
      <ToolButton title="Zoom in (Ctrl+=)" onClick={() => requestZoom(1.25)}>
        {Icon.plus}
      </ToolButton>

      <Divider />

      <div className="hidden lg:contents">{unitSelect}</div>
      <div className="hidden items-center gap-1 lg:flex">{secondary(true)}</div>

      <div className="flex-1" />

      {/* Sync indicator — only meaningful when the server holds the document. */}
      {apiDriven && (
        <span
          title={
            syncStatus === "error"
              ? "Changes could not be saved to the server"
              : syncStatus === "saving"
                ? "Saving…"
                : "All changes saved"
          }
          className={`mr-1 flex shrink-0 items-center gap-1.5 text-[11px] ${
            syncStatus === "error" ? "text-red-400" : "text-gray-500"
          }`}
        >
          <span
            className={`h-1.5 w-1.5 rounded-full ${
              syncStatus === "error"
                ? "bg-red-500"
                : syncStatus === "saving" || syncStatus === "loading"
                  ? "animate-pulse bg-amber-400"
                  : "bg-emerald-500"
            }`}
          />
          <span className="hidden lg:inline">
            {syncStatus === "error"
              ? "Not saved"
              : syncStatus === "saving"
                ? "Saving"
                : syncStatus === "loading"
                  ? "Loading"
                  : "Saved"}
          </span>
        </span>
      )}

      {/* Embedded in the storefront there is nowhere for "Home" to go. */}
      {!apiDriven && (
        <Link
          href="/"
          className="hidden shrink-0 whitespace-nowrap text-xs text-gray-400 hover:text-white lg:inline"
        >
          ← Home
        </Link>
      )}

      <div className="hidden lg:contents">{accountButton}</div>

      {/* NEW CHANGE: prominent Reset Builder button */}
      <button
        type="button"
        onClick={handleReset}
        title="Reset the entire builder"
        aria-label="Reset the entire builder"
        className="hidden h-9 shrink-0 items-center gap-1.5 rounded border border-red-500/50 px-3 text-xs font-semibold text-red-300 transition-colors hover:bg-red-500/15 hover:text-red-200 sm:h-8 lg:flex"
      >
        {Icon.reset}
        <span className="hidden lg:inline">Reset</span>
      </button>

      {/* NEW: Export becomes Add to Cart when the builder was opened from the
          store. The standalone download flow is untouched below. */}
      {primaryCta}

      {/* Overflow sheet — small screens only. */}
      <button
        type="button"
        onClick={() => setMoreOpen((v) => !v)}
        title="More tools"
        aria-label="More tools"
        aria-expanded={moreOpen}
        className={`flex h-9 w-9 shrink-0 items-center justify-center rounded lg:hidden ${
          moreOpen ? "bg-surface-3 text-white" : "text-gray-400"
        }`}
      >
        {Icon.more}
      </button>

      {moreOpen && (
        <>
          <div
            className="fixed inset-0 top-12 z-40 bg-black/50 lg:hidden"
            onClick={() => setMoreOpen(false)}
          />
          <div className="absolute inset-x-2 top-full z-50 mt-1 max-h-[70vh] overflow-y-auto overscroll-contain rounded-xl border border-surface-3 bg-surface-1 p-3 shadow-2xl lg:hidden">
            <div className="mb-3 flex items-center gap-2">
              <span className="text-[10px] uppercase tracking-wide text-gray-500">
                Unit
              </span>
              {unitSelect}
              {accountButton}
            </div>
            <div className="grid grid-cols-2 gap-2">{secondary(false)}</div>
            <button
              type="button"
              onClick={() => {
                setMoreOpen(false);
                handleReset();
              }}
              className="mt-3 flex h-11 w-full items-center justify-center gap-1.5 rounded-lg border border-red-500/50 text-xs font-semibold text-red-300"
            >
              {Icon.reset}
              Reset builder
            </button>
            {!apiDriven && (
              <Link
                href="/"
                className="mt-2 flex h-10 items-center justify-center text-xs text-gray-400"
              >
                ← Home
              </Link>
            )}
          </div>
        </>
      )}

      <input
        ref={fileRef}
        type="file"
        accept=".json,application/json"
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) void loadProjectFile(f);
          e.target.value = "";
        }}
      />
    </div>
  );
}
