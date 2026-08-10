"use client";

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

function BuilderLayout() {
  const hasSelection = useBuilder((s) => s.selectedIds.length > 0);
  // NEW CHANGE: global custom-crop target, triggered from any "Crop" button
  const croppingAssetId = useBuilder((s) => s.croppingAssetId);
  const croppingAsset = useBuilder((s) =>
    s.assets.find((a) => a.id === s.croppingAssetId)
  );
  const setCroppingAsset = useBuilder((s) => s.setCroppingAsset);

  useFontPreload();
  useGallery();

  return (
    <div className="flex h-screen flex-col overflow-hidden bg-surface-0 text-gray-100">
      <Toolbar />
      <div className="flex min-h-0 flex-1">
        <LibrarySidebar />

        <div className="flex min-w-0 flex-1 flex-col">
          <SheetTabs />
          <div className="flex shrink-0">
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
              className="relative shrink-0 overflow-hidden border-r border-surface-3"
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
        <NestOptionsProvider>
          <aside className="flex w-72 shrink-0 flex-col overflow-y-auto border-l border-surface-3 bg-surface-1">
            {hasSelection && <PropertiesPanel />}
            <PrimaryPanel />
            <AdvancedOptions>
              <SheetInfoPanel />
              <NestPanel />
              <SheetConfigPanel />
            </AdvancedOptions>
          </aside>
        </NestOptionsProvider>
      </div>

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
  );
}
