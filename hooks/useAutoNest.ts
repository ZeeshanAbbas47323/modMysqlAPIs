"use client";

import { useCallback, useState } from "react";
import {
  nestInWorker,
  requiredHeightInWorker,
} from "@/lib/nesting/client";
import { packItemsIntoSheets, type PackedSheet } from "@/lib/nesting/sheets";
import type {
  NestItem,
  NestOptions,
  NestPlacement,
  NestRequest,
  ObstacleRect,
} from "@/lib/nesting/types";
import { SHEET_HEIGHTS } from "@/lib/presets";
import { useBuilder, type SheetBuild } from "@/lib/store";
import type { CanvasElement } from "@/lib/types";
import { elementAABB, LOW_DPI_THRESHOLD } from "@/lib/units";

export type NestScope = "all" | "selected";

/** Build the nest request from current store state. */
function buildRequest(
  scope: NestScope,
  options: NestOptions
): NestRequest | null {
  const { elements, sheet, selectedIds } = useBuilder.getState();
  const visible = elements.filter((e) => e.visible);

  const packable = visible.filter((e) =>
    scope === "selected"
      ? selectedIds.includes(e.id) && !e.locked
      : !e.locked
  );
  if (packable.length === 0) return null;

  const fixed = visible.filter((e) => !packable.some((p) => p.id === e.id));
  const obstacles: ObstacleRect[] = fixed.map((e) => {
    const box = elementAABB(e);
    return { left: box.left, top: box.top, right: box.right, bottom: box.bottom };
  });

  return {
    items: packable.map((e) => {
      const box = elementAABB(e);
      return {
        id: e.id,
        w: box.width,
        h: box.height,
        hash: `${e.type === "image" ? e.assetId : "text:" + e.id}|${box.width.toFixed(3)}x${box.height.toFixed(3)}`,
      };
    }),
    sheetWidth: sheet.widthIn,
    sheetHeight: sheet.heightIn,
    options,
    obstacles,
  };
}

/** Warn when auto-scaling pushed any placed design below the DPI floor. */
function warnLowDpi(scale: number): void {
  if (scale >= 1) return;
  const { elements, assets, pushToast } = useBuilder.getState();
  const low = elements.filter((e) => {
    if (e.type !== "image") return false;
    const asset = assets.find((a) => a.id === e.assetId);
    return asset && asset.naturalWidth / e.widthIn < LOW_DPI_THRESHOLD;
  });
  if (low.length > 0) {
    pushToast(
      "warning",
      `Auto-scale left ${low.length} design${low.length === 1 ? "" : "s"} below ${LOW_DPI_THRESHOLD} DPI`
    );
  }
}

function itemFor(el: CanvasElement): NestItem {
  const box = elementAABB(el);
  return {
    id: el.id,
    w: box.width,
    h: box.height,
    hash: `${el.type === "image" ? el.assetId : "text:" + el.id}|${box.width.toFixed(3)}x${box.height.toFixed(3)}`,
  };
}

function obstacleFor(el: CanvasElement): ObstacleRect {
  const b = elementAABB(el);
  return { left: b.left, top: b.top, right: b.right, bottom: b.bottom };
}

/** Move an element into the slot the packer gave it (same maths as applyNestResult). */
function moveTo(el: CanvasElement, p: NestPlacement): CanvasElement {
  return {
    ...el,
    x: p.x + p.w / 2,
    y: p.y + p.h / 2,
    rotation: el.rotation + (p.rotated ? 90 : 0),
  };
}

/**
 * Re-nest the ENTIRE build — every unlocked design on every sheet in one
 * packing run — and write back the sheets it actually needs.
 *
 * Nesting one sheet at a time (what this used to do) can never reduce the
 * sheet count: freeing space on sheet 1 does nothing for the designs sitting
 * on sheet 2. Packing the whole build lets those designs come back, and any
 * sheet left empty disappears.
 *
 * Returns null when the caller should fall back to the single-sheet path.
 */
async function nestWholeBuild(
  options: NestOptions
): Promise<{ placed: number; sheets: number; stats: PackedSheet["stats"] } | null> {
  const { sheets, product } = useBuilder.getState();
  if (sheets.length === 0) return null;

  const heights =
    product && product.heights.length > 0 ? product.heights : SHEET_HEIGHTS;
  const sheetWidth = sheets[0].config.widthIn;

  // Locked and hidden designs never move, and they hold their sheet open.
  const pinnedPerSheet = sheets.map((sh) =>
    sh.elements.filter((e) => e.locked || !e.visible)
  );
  const movable = sheets.flatMap((sh) =>
    sh.elements.filter((e) => !e.locked && e.visible)
  );
  if (movable.length === 0) return null;

  const byId = new Map(movable.map((e) => [e.id, e]));
  const packed = await packItemsIntoSheets({
    items: movable.map(itemFor),
    sheetWidth,
    heights,
    slots: pinnedPerSheet.map((list) => list.map(obstacleFor)),
    options: { ...options, allowScale: false },
    nest: nestInWorker,
  });
  if (packed.sheets.length === 0 || packed.unplaceable.length > 0) return null;

  const lastPinned = pinnedPerSheet.reduce(
    (last, list, i) => (list.length > 0 ? i : last),
    -1
  );
  const count = Math.max(packed.sheets.length, lastPinned + 1);

  const builds: SheetBuild[] = [];
  for (let i = 0; i < count; i++) {
    const sheet = packed.sheets[i];
    const pinned = pinnedPerSheet[i] ?? [];
    const moved = sheet
      ? sheet.placements.map((p) => moveTo(byId.get(p.id)!, p))
      : [];
    builds.push({
      heightIn: sheet?.heightIn ?? sheets[i]?.config.heightIn ?? heights[0],
      elements: [...pinned, ...moved],
    });
  }

  useBuilder.getState().rebuildSheets(builds);
  return {
    placed: movable.length,
    sheets: builds.length,
    stats: packed.sheets[0].stats,
  };
}

export function useAutoNest() {
  const [busy, setBusy] = useState(false);

  const nest = useCallback(async (scope: NestScope, options: NestOptions) => {
    const request = buildRequest(scope, options);
    const s = useBuilder.getState();
    if (!request) {
      s.pushToast("warning", "Nothing to nest — add or select designs first.");
      return;
    }

    // "Nest all" re-flows the whole build so it can drop a sheet. Auto-scale
    // stays on the single-sheet path: shrinking artwork to fit is a per-sheet
    // decision, and with multiple sheets the answer is another sheet instead.
    if (scope === "all" && !options.allowScale) {
      setBusy(true);
      try {
        const whole = await nestWholeBuild(options);
        if (whole) {
          const store = useBuilder.getState();
          store.setNestStats({ ...whole.stats, placed: whole.placed, overflow: 0 });
          store.pushToast(
            "success",
            `Nested ${whole.placed} designs onto ${whole.sheets} sheet${whole.sheets === 1 ? "" : "s"}`
          );
          return;
        }
        // fell through: pack failed or had nothing to do → single-sheet path
      } catch {
        // ignore and fall back
      } finally {
        setBusy(false);
      }
    }

    setBusy(true);
    try {
      const result = await nestInWorker(request);
      const store = useBuilder.getState();
      store.applyNestResult(
        result.placements,
        result.overflowIds,
        result.stats.scale
      );
      store.setNestStats(result.stats);
      warnLowDpi(result.stats.scale);
      if (result.overflowIds.length === 0) {
        store.pushToast(
          "success",
          `Nested ${result.stats.placed} designs — ${(result.stats.utilization * 100).toFixed(1)}% utilization`
        );
      }
    } catch (err) {
      useBuilder
        .getState()
        .pushToast(
          "error",
          err instanceof Error ? err.message : "Auto-nest failed"
        );
    } finally {
      setBusy(false);
    }
  }, []);

  /** Overflow action: grow the sheet just enough, then re-nest everything. */
  const extendSheetAndNest = useCallback(
    async (options: NestOptions) => {
      const request = buildRequest("all", options);
      if (!request) return;
      setBusy(true);
      try {
        const height = await requiredHeightInWorker(request);
        const store = useBuilder.getState();
        const newHeight = Math.min(240, Math.ceil(height));
        store.setSheet({ heightIn: newHeight });
        store.pushToast(
          "info",
          `Sheet extended to ${store.sheet.widthIn}" × ${newHeight}"`
        );
      } finally {
        setBusy(false);
      }
      await nest("all", { ...options, allowScale: false });
    },
    [nest]
  );

  return { nest, extendSheetAndNest, busy };
}
