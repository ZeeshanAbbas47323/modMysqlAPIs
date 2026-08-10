"use client";

import { useAutoNest } from "@/hooks/useAutoNest";
import { SHEET_HEIGHTS } from "@/lib/presets";
import { useBuilder } from "@/lib/store";
import { useNestOptions } from "./NestOptionsContext";

/**
 * The always-visible top of the right sidebar: pick a sheet length, press nest.
 *
 * Everything else moved into <AdvancedOptions>. The one thing here that is not
 * a "main control" is the overflow warning — it is the result of pressing Nest
 * all and it is actionable ("Extend sheet" / "Auto scale"), so burying it in a
 * collapsed drawer would mean designs silently fail to fit.
 */
export default function PrimaryPanel() {
  const sheet = useBuilder((s) => s.sheet);
  const setSheet = useBuilder((s) => s.setSheet);
  const addSheet = useBuilder((s) => s.addSheet);
  const product = useBuilder((s) => s.product);
  const elementsCount = useBuilder((s) => s.elements.length);
  const stats = useBuilder((s) => s.nestStats);

  const { nest, extendSheetAndNest, busy } = useAutoNest();
  const { buildOptions, setAllowScale } = useNestOptions();

  // Sizes come from the product when the storefront opened this session, so a
  // 43" sublimation build offers 24/30/36/48… rather than the DTF 12" ladder.
  // Standalone falls back to the built-in list.
  const heights =
    product && product.heights.length > 0 ? product.heights : SHEET_HEIGHTS;
  const width = sheet.widthIn;

  const heightIndex = heights.indexOf(sheet.heightIn);
  const atMin = heightIndex === 0;
  const atMax = heightIndex === heights.length - 1;

  const stepHeight = (dir: 1 | -1) => {
    const idx = heightIndex === -1 ? 0 : heightIndex;
    const next = heights[Math.min(heights.length - 1, Math.max(0, idx + dir))];
    if (next !== undefined) setSheet({ heightIn: next });
  };

  return (
    <div className="border-b border-surface-3 p-3">
      <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-gray-400">
        Sheet size
      </h3>

      <div className="mb-2 flex items-center justify-between rounded border border-surface-3 bg-surface-2 px-2.5 py-1.5 text-xs">
        <span className="text-gray-400">
          {product ? product.name : "Width (fixed)"}
        </span>
        <span className="font-semibold tabular-nums text-gray-100">
          {width}&quot; wide
        </span>
      </div>

      <label className="mb-1.5 block text-[10px] uppercase tracking-wide text-gray-500">
        Height
      </label>
      <div className="flex items-stretch gap-1.5">
        <button
          type="button"
          onClick={() => stepHeight(-1)}
          disabled={atMin}
          aria-label="Shorter sheet"
          className="flex w-8 shrink-0 items-center justify-center rounded border border-surface-3 text-gray-300 hover:border-gray-500 disabled:opacity-30"
        >
          −
        </button>
        <select
          value={sheet.heightIn}
          onChange={(e) => setSheet({ heightIn: parseFloat(e.target.value) })}
          className="flex-1 rounded border border-surface-3 bg-surface-2 px-2 py-1.5 text-xs text-gray-100 outline-none focus:border-accent"
        >
          {heights.map((h) => (
            <option key={h} value={h}>
              {width}&quot; × {h}&quot;
            </option>
          ))}
        </select>
        <button
          type="button"
          onClick={() => stepHeight(1)}
          disabled={atMax}
          aria-label="Taller sheet"
          className="flex w-8 shrink-0 items-center justify-center rounded border border-surface-3 text-gray-300 hover:border-gray-500 disabled:opacity-30"
        >
          +
        </button>
      </div>

      {atMax && (
        <div className="mt-2 rounded-lg border border-amber-500/40 bg-amber-950/40 p-2.5 text-[11px] text-amber-200">
          <p className="mb-2">
            This sheet is at the {heights[heights.length - 1]}&quot; maximum.
            Need more room?
          </p>
          <button
            type="button"
            onClick={addSheet}
            className="w-full rounded bg-amber-500/20 px-2 py-1 font-medium hover:bg-amber-500/30"
          >
            + Create additional sheet
          </button>
        </div>
      )}

      <button
        type="button"
        disabled={busy || elementsCount === 0}
        onClick={() => void nest("all", buildOptions())}
        className="mt-3 w-full rounded bg-accent px-3 py-2 text-sm font-semibold text-black transition-colors hover:bg-accent-hover disabled:cursor-not-allowed disabled:opacity-40"
      >
        {busy ? "Nesting…" : "Nest all"}
      </button>

      {stats && stats.overflow > 0 && (
        <div className="mt-2 rounded-lg border border-amber-500/40 bg-amber-950/40 p-2.5 text-xs text-amber-200">
          <p className="mb-2 font-medium">
            {stats.overflow} design{stats.overflow === 1 ? "" : "s"} could not
            fit. Increase sheet length or allow scaling.
          </p>
          <div className="flex gap-1.5">
            <button
              type="button"
              disabled={busy}
              onClick={() => void extendSheetAndNest(buildOptions())}
              className="flex-1 rounded bg-amber-500/20 px-2 py-1 font-medium hover:bg-amber-500/30 disabled:opacity-40"
            >
              Extend sheet
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                setAllowScale(true);
                void nest("all", { ...buildOptions(), allowScale: true });
              }}
              className="flex-1 rounded bg-amber-500/20 px-2 py-1 font-medium hover:bg-amber-500/30 disabled:opacity-40"
            >
              Auto scale
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
