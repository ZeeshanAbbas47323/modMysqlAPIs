"use client";

import { createContext, useContext, useMemo, useState } from "react";
import type {
  ArrangeMode,
  NestOptions,
  OptimizationMode,
  PlacementOrientation,
} from "@/lib/nesting/types";
import { SAFE_ZONE_IN } from "@/lib/presets";
import { useBuilder } from "@/lib/store";

/**
 * Auto-nest settings, lifted out of NestPanel.
 *
 * The "Nest all" button sits in the always-visible part of the sidebar while
 * the settings that feed it live inside the collapsed "Advanced options", so
 * the two need to share state. Deliberately a context and NOT the zustand
 * store: store state is serialised by the autosave in useGangSheetSession, and
 * these are throwaway UI preferences the server has no schema for.
 */
type NestOptionsValue = {
  mode: ArrangeMode;
  setMode: (v: ArrangeMode) => void;
  optimization: OptimizationMode;
  setOptimization: (v: OptimizationMode) => void;
  allowRotation: boolean;
  setAllowRotation: (v: boolean) => void;
  orientation: PlacementOrientation;
  setOrientation: (v: PlacementOrientation) => void;
  spacing: number;
  setSpacing: (v: number) => void;
  allowScale: boolean;
  setAllowScale: (v: boolean) => void;
  minScale: number;
  setMinScale: (v: number) => void;
  /** Snapshot of the current settings in the shape the nesting engine wants. */
  buildOptions: () => NestOptions;
};

const Ctx = createContext<NestOptionsValue | null>(null);

export function NestOptionsProvider({
  children,
}: {
  children: React.ReactNode;
}) {
  const showSafeZone = useBuilder((s) => s.sheet.showSafeZone);

  const [mode, setMode] = useState<ArrangeMode>("compact");
  const [optimization, setOptimization] = useState<OptimizationMode>("balanced");
  const [allowRotation, setAllowRotation] = useState(true);
  const [orientation, setOrientation] = useState<PlacementOrientation>("smart");
  const [spacing, setSpacing] = useState(0.125);
  const [allowScale, setAllowScale] = useState(false);
  const [minScale, setMinScale] = useState(70);

  const value = useMemo<NestOptionsValue>(
    () => ({
      mode,
      setMode,
      optimization,
      setOptimization,
      allowRotation,
      setAllowRotation,
      orientation,
      setOrientation,
      spacing,
      setSpacing,
      allowScale,
      setAllowScale,
      minScale,
      setMinScale,
      buildOptions: () => ({
        mode,
        optimization: mode === "production" ? "maximum" : optimization,
        allowRotation,
        orientation,
        spacing,
        margin: showSafeZone ? SAFE_ZONE_IN : 0,
        allowScale,
        minScale: minScale / 100,
      }),
    }),
    [
      mode,
      optimization,
      allowRotation,
      orientation,
      spacing,
      allowScale,
      minScale,
      showSafeZone,
    ]
  );

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useNestOptions(): NestOptionsValue {
  const v = useContext(Ctx);
  if (!v) throw new Error("useNestOptions must be used inside NestOptionsProvider");
  return v;
}
