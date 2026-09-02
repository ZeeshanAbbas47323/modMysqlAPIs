"use client";

import { useCallback, useEffect, useState } from "react";
import { useFontPreload } from "@/hooks/useFontPreload";
import { useGallery } from "@/hooks/useGallery";
import { useBuilder } from "@/lib/store";
import AddToCartModal from "./AddToCartModal";
import AdvancedOptions from "./AdvancedOptions";
import AuthModal from "./AuthModal";
import CanvasStage from "./CanvasStage";
import { GangSheetSessionProvider } from "./GangSheetSessionProvider";
import CropModal from "./CropModal";
import ExportHistoryModal from "./ExportHistoryModal";
import ExportModal from "./ExportModal";
import ExportQueue from "./ExportQueue";
import FooterSummary from "./FooterSummary";
import LibrarySidebar from "./LibrarySidebar";
import NestPanel from "./NestPanel";
import { NestOptionsProvider } from "./NestOptionsContext";
import PlacementModal from "./PlacementModal";
import PrimaryPanel from "./PrimaryPanel";
import PropertiesPanel from "./PropertiesPanel";
import QualityCheckModal from "./QualityCheckModal";
import Ruler, { RULER_THICKNESS } from "./Ruler";
import SheetConfigPanel from "./SheetConfigPanel";
import SheetInfoPanel from "./SheetInfoPanel";
import SheetTabs from "./SheetTabs";
import ShortcutsModal from "./ShortcutsModal";
import Toasts from "./Toasts";
import Toolbar from "./Toolbar";

export default function BuilderShell() {
  // The provider is inert in standalone mode; it only activates when the URL
  // carries ?session=&token= from the storefront handoff.
  return (
    <GangSheetSessionProvider>
      <BuilderLayout />
    </GangSheetSessionProvider>
  );
}

/** Which side panel a phone/tablet user has pulled open over the canvas. */
type MobileDrawer = "library" | "settings" | null;

/**
 * Slide-over wrapper used below `lg`. On desktop the same panels are rendered
 * inline instead, so nothing here affects the pointer-driven layout.
 */
function Drawer({
  open,
  side,
  label,
  onClose,
  scroll = true,
  children,
}: {
  open: boolean;
  side: "left" | "right";
  label: string;
  /** Panels that scroll internally (the library) opt out of the outer scroll. */
  scroll?: boolean;
  onClose: () => void;
  children: React.ReactNode;
}) {
  return (
    <div
      className={`fixed inset-0 z-40 lg:hidden ${open ? "" : "pointer-events-none"}`}
      aria-hidden={!open}
    >
      <div
        onClick={onClose}
        className={`absolute inset-0 bg-black/60 transition-opacity duration-200 ${
          open ? "opacity-100" : "opacity-0"
        }`}
      />
      <div
        role="dialog"
        aria-label={label}
        className={`absolute inset-y-0 flex w-[86vw] max-w-sm flex-col bg-surface-1 shadow-2xl transition-transform duration-200 ease-out ${
          side === "left" ? "left-0" : "right-0"
        } ${open ? "translate-x-0" : side === "left" ? "-translate-x-full" : "translate-x-full"}`}
      >
        <div className="flex h-11 shrink-0 items-center justify-between border-b border-surface-3 px-3">
          <span className="text-xs font-semibold uppercase tracking-wide text-gray-300">
            {label}
          </span>
          <button
            type="button"
            onClick={onClose}
            aria-label={`Close ${label}`}
            className="flex h-9 w-9 items-center justify-center rounded text-gray-400 hover:bg-surface-3 hover:text-white"
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="M18 6 6 18M6 6l12 12" /></svg>
          </button>
        </div>
        <div
          className={`flex min-h-0 flex-1 flex-col overscroll-contain ${
            scroll ? "overflow-y-auto" : "overflow-hidden"
          }`}
        >
          {children}
        </div>
      </div>
    </div>
  );
}

function BuilderLayout() {
  const hasSelection = useBuilder((s) => s.selectedIds.length > 0);
  // NEW CHANGE: global custom-crop target, triggered from any "Crop" button
  const croppingAssetId = useBuilder((s) => s.croppingAssetId);
  const croppingAsset = useBuilder((s) =>
    s.assets.find((a) => a.id === s.croppingAssetId)
  );
  const setCroppingAsset = useBuilder((s) => s.setCroppingAsset);

  const [drawer, setDrawer] = useState<MobileDrawer>(null);
  const closeDrawer = useCallback(() => setDrawer(null), []);

  useFontPreload();
  useGallery();

  // Escape closes a drawer before anything else picks the key up.
  useEffect(() => {
    if (!drawer) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setDrawer(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [drawer]);

  const rightPanel = (
    <>
      {hasSelection && <PropertiesPanel />}
      <PrimaryPanel />
      <AdvancedOptions>
        <SheetInfoPanel />
        <NestPanel />
        <SheetConfigPanel />
      </AdvancedOptions>
    </>
  );

  return (
    <NestOptionsProvider>
      <div className="flex h-[100dvh] flex-col overflow-hidden bg-surface-0 text-gray-100">
        <Toolbar />
        <div className="flex min-h-0 flex-1">
          {/* Left library — inline from lg up, slide-over below it. */}
          <div className="hidden w-64 shrink-0 lg:flex">
            <LibrarySidebar />
          </div>

          <div className="flex min-w-0 flex-1 flex-col">
            <SheetTabs />
            {/* Rulers cost ~26px on each axis and are unusable with a finger,
                so phones and small tablets get the canvas instead. */}
            <div className="hidden shrink-0 md:flex">
              <div
                className="shrink-0 border-b border-r border-surface-3 bg-surface-1"
                style={{ width: RULER_THICKNESS, height: RULER_THICKNESS }}
              />
              <div
                className="relative min-w-0 flex-1 overflow-hidden border-b border-surface-3"
                style={{ height: RULER_THICKNESS }}
              >
                <Ruler orientation="horizontal" />
              </div>
            </div>
            <div className="flex min-h-0 flex-1">
              <div
                className="relative hidden shrink-0 overflow-hidden border-r border-surface-3 md:block"
                style={{ width: RULER_THICKNESS }}
              >
                <Ruler orientation="vertical" />
              </div>
              <div className="relative min-w-0 flex-1">
                <CanvasStage />
              </div>
            </div>
            <FooterSummary />
          </div>

          {/* Right sidebar: the two decisions every customer makes (how long a
              sheet, then nest it) stay visible. Every other control sits behind
              "Advanced options". PropertiesPanel is exempt — it is contextual
              editing for the current selection, not a setting. */}
          <aside className="hidden w-72 shrink-0 flex-col overflow-y-auto border-l border-surface-3 bg-surface-1 lg:flex">
            {rightPanel}
          </aside>
        </div>

        {/* Mobile command bar: the two panels the desktop keeps pinned open. */}
        <div className="flex h-14 shrink-0 items-stretch gap-2 border-t border-surface-3 bg-surface-1 px-3 pb-[env(safe-area-inset-bottom)] lg:hidden">
          <button
            type="button"
            onClick={() => setDrawer("library")}
            className="flex flex-1 items-center justify-center gap-2 rounded-lg border border-surface-3 text-xs font-medium text-gray-200 active:bg-surface-3"
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><rect x="3" y="3" width="18" height="18" rx="2" /><circle cx="8.5" cy="8.5" r="1.5" /><path d="m21 15-5-5L5 21" /></svg>
            Images &amp; text
          </button>
          <button
            type="button"
            onClick={() => setDrawer("settings")}
            className="relative flex flex-1 items-center justify-center gap-2 rounded-lg bg-accent text-xs font-semibold text-black active:opacity-90"
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M3 6h18M3 12h18M3 18h18" /></svg>
            {hasSelection ? "Edit selection" : "Sheet & nest"}
          </button>
        </div>

        <Drawer
          open={drawer === "library"}
          side="left"
          label="Images & text"
          onClose={closeDrawer}
          scroll={false}
        >
          <LibrarySidebar />
        </Drawer>
        <Drawer
          open={drawer === "settings"}
          side="right"
          label={hasSelection ? "Selection & sheet" : "Sheet & nest"}
          onClose={closeDrawer}
        >
          {rightPanel}
        </Drawer>

        <Toasts />
        <ShortcutsModal />
        <QualityCheckModal />
        <ExportModal />
        <AddToCartModal />
        <ExportHistoryModal />
        <AuthModal />
        <ExportQueue />
        <PlacementModal />
        {croppingAssetId && croppingAsset && (
          <CropModal asset={croppingAsset} onClose={() => setCroppingAsset(null)} />
        )}
      </div>
    </NestOptionsProvider>
  );
}
