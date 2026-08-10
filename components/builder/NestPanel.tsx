"use client";

import { useAutoNest } from "@/hooks/useAutoNest";
import type {
  ArrangeMode,
  OptimizationMode,
  PlacementOrientation,
} from "@/lib/nesting/types";
import { useBuilder } from "@/lib/store";
import { useNestOptions } from "./NestOptionsContext";
import NumField from "./NumField";

const MODES: { value: ArrangeMode; label: string; hint: string }[] = [
  { value: "compact", label: "Compact", hint: "Maximum density free-form packing" },
  { value: "rows", label: "Rows", hint: "Uniform rows — DTF-cut friendly" },
  { value: "grid", label: "Grid", hint: "Uniform cells, ideal for identical designs" },
  { value: "production", label: "Production", hint: "Multi-pass packing for best utilization" },
];

const OPTIMIZATIONS: { value: OptimizationMode; label: string }[] = [
  { value: "fast", label: "Fast" },
  { value: "balanced", label: "Balanced" },
  { value: "maximum", label: "Maximum" },
];

const ORIENTATIONS: { value: PlacementOrientation; label: string; hint: string }[] = [
  { value: "smart", label: "Smart", hint: "Landscape first; portrait only when it packs significantly denser" },
  { value: "horizontal", label: "Horiz", hint: "Force landscape orientation" },
  { value: "vertical", label: "Vert", hint: "Force portrait orientation" },
];

/**
 * Auto-nest tuning. Lives inside <AdvancedOptions>; the "Nest all" button and
 * the overflow warning it produces stay in <PrimaryPanel> so the primary action
 * is reachable without opening the drawer.
 */
export default function NestPanel() {
  const selectedCount = useBuilder((s) => s.selectedIds.length);
  const stats = useBuilder((s) => s.nestStats);

  const { nest, busy } = useAutoNest();

  const {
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
    buildOptions,
  } = useNestOptions();

  return (
    <div className="border-b border-surface-3 p-3">
      <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-gray-400">
        Auto-Nest
      </h3>

      <div className="mb-2 grid grid-cols-2 gap-1.5">
        {MODES.map((m) => (
          <button
            key={m.value}
            type="button"
            title={m.hint}
            onClick={() => setMode(m.value)}
            className={`rounded border px-2 py-1.5 text-xs transition-colors ${
              mode === m.value
                ? "border-accent/70 bg-accent/10 text-accent"
                : "border-surface-3 text-gray-300 hover:border-gray-500"
            }`}
          >
            {m.label}
          </button>
        ))}
      </div>

      {mode !== "production" && (
        <div className="mb-2 flex items-center justify-between text-xs text-gray-300">
          <span>Effort</span>
          <div className="flex overflow-hidden rounded border border-surface-3">
            {OPTIMIZATIONS.map((o) => (
              <button
                key={o.value}
                type="button"
                onClick={() => setOptimization(o.value)}
                className={`px-2 py-1 text-[11px] ${
                  optimization === o.value
                    ? "bg-surface-3 text-accent"
                    : "text-gray-400 hover:bg-surface-2 hover:text-gray-100"
                }`}
              >
                {o.label}
              </button>
            ))}
          </div>
        </div>
      )}

      <label className="flex cursor-pointer items-center justify-between py-1 text-xs text-gray-300">
        Allow 90° rotation
        <input
          type="checkbox"
          checked={allowRotation}
          onChange={(e) => setAllowRotation(e.target.checked)}
          className="h-3.5 w-3.5 accent-accent"
        />
      </label>

      <div
        className={`flex items-center justify-between py-1 text-xs text-gray-300 ${
          allowRotation ? "" : "opacity-40"
        }`}
        title={
          allowRotation
            ? "How auto-nest orients artwork"
            : "Enable 90° rotation to control placement orientation"
        }
      >
        <span>Placement</span>
        <div className="flex overflow-hidden rounded border border-surface-3">
          {ORIENTATIONS.map((o) => (
            <button
              key={o.value}
              type="button"
              title={o.hint}
              disabled={!allowRotation}
              onClick={() => setOrientation(o.value)}
              className={`px-2 py-1 text-[11px] ${
                orientation === o.value
                  ? "bg-surface-3 text-accent"
                  : "text-gray-400 hover:bg-surface-2 hover:text-gray-100"
              } disabled:cursor-not-allowed`}
            >
              {o.label}
            </button>
          ))}
        </div>
      </div>

      <div className="flex items-center justify-between gap-2 py-1">
        <span className="text-xs text-gray-300">Spacing</span>
        <div className="w-24">
          <NumField
            label=""
            value={spacing}
            min={0}
            max={2}
            step={0.0625}
            suffix="in"
            onCommit={setSpacing}
          />
        </div>
      </div>

      <label className="flex cursor-pointer items-center justify-between py-1 text-xs text-gray-300">
        Allow auto-scale to fit
        <input
          type="checkbox"
          checked={allowScale}
          onChange={(e) => setAllowScale(e.target.checked)}
          className="h-3.5 w-3.5 accent-accent"
        />
      </label>
      {allowScale && (
        <div className="flex items-center justify-between gap-2 py-1">
          <span className="text-xs text-gray-300">Minimum scale</span>
          <div className="w-24">
            <NumField
              label=""
              value={minScale}
              min={25}
              max={100}
              step={5}
              decimals={0}
              suffix="%"
              onCommit={setMinScale}
            />
          </div>
        </div>
      )}

      <button
        type="button"
        disabled={busy || selectedCount === 0}
        onClick={() => void nest("selected", buildOptions())}
        title="Nest only the selected designs around everything else"
        className="mt-2 w-full rounded border border-surface-3 px-2 py-1.5 text-xs text-gray-300 hover:border-gray-500 disabled:cursor-not-allowed disabled:opacity-40"
      >
        Nest selected
      </button>

      {stats && (
        <div className="mt-3 space-y-1 rounded-lg bg-surface-2 p-2.5 text-xs">
          <div className="flex justify-between text-gray-300">
            <span>Sheet utilization</span>
            <span className="font-semibold text-white tabular-nums">
              {(stats.utilization * 100).toFixed(1)}%
            </span>
          </div>
          <div className="h-1.5 overflow-hidden rounded-full bg-surface-3">
            <div
              className="h-full rounded-full bg-emerald-500 transition-all"
              style={{ width: `${Math.min(100, stats.utilization * 100)}%` }}
            />
          </div>
          <div className="flex justify-between text-gray-400">
            <span>Empty area</span>
            <span className="tabular-nums">
              {(100 - stats.utilization * 100).toFixed(1)}%
            </span>
          </div>
          <div className="flex justify-between text-gray-400">
            <span>Placed / rows</span>
            <span className="tabular-nums">
              {stats.placed} / {stats.rows}
            </span>
          </div>
          {stats.scale < 1 && (
            <div className="flex justify-between text-amber-400">
              <span>Auto-scaled to</span>
              <span className="tabular-nums">{Math.round(stats.scale * 100)}%</span>
            </div>
          )}
          <div className="flex justify-between text-gray-500">
            <span>
              {stats.strategy}
              {stats.orientation ? ` · ${stats.orientation}` : ""}
            </span>
            <span className="tabular-nums">{stats.durationMs} ms</span>
          </div>
        </div>
      )}
    </div>
  );
}
