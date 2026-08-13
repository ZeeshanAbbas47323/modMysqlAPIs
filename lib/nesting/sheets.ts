"use client";

import { nestInWorker } from "./client";
import type {
  NestItem,
  NestOptions,
  NestPlacement,
  NestResult,
  ObstacleRect,
} from "./types";
import { normalizeHeightIn } from "../presets";

/** Safety ceiling so a pathological batch can't spawn unbounded sheets. */
export const MAX_SHEETS = 40;

export interface PackedSheet {
  heightIn: number;
  placements: NestPlacement[];
  stats: NestResult["stats"];
}

export interface PackSheetsParams {
  items: NestItem[];
  sheetWidth: number;
  /** Legal sheet heights, ascending. The last entry is the tallest sheet. */
  heights: readonly number[];
  /**
   * Obstacles per existing sheet slot, in order. Slot 0 is the first sheet.
   * These are the designs that must not move (locked or hidden); everything
   * else is an item and gets re-flowed.
   */
  slots: ObstacleRect[][];
  options: NestOptions;
  /** Pin the first sheet to this height instead of auto-sizing it. */
  firstHeightFixed?: number;
}

/**
 * Greedy multi-sheet packer — the single place that decides both how artwork
 * is arranged AND how many sheets it takes.
 *
 * Both entry points share it so they cannot disagree:
 *   - placing new copies  (hooks/usePlacement)
 *   - re-nesting a build  (hooks/useAutoNest)
 *
 * The rule it enforces: a sheet is always packed at the TALLEST size the
 * product allows before another sheet is considered, and it is only shrunk to
 * the smallest ladder size that still holds the result. A new sheet therefore
 * appears only when something genuinely cannot fit on the ones already open.
 */
export async function packItemsIntoSheets({
  items,
  sheetWidth,
  heights,
  slots,
  options,
  firstHeightFixed,
}: PackSheetsParams): Promise<{
  sheets: PackedSheet[];
  unplaceable: string[];
}> {
  const maxHeight = heights[heights.length - 1];
  const out: PackedSheet[] = [];
  let remaining = items;
  let slotIndex = 0;

  while (remaining.length > 0 && out.length < MAX_SHEETS) {
    const obstacles = slots[slotIndex] ?? [];
    const fixed = slotIndex === 0 ? firstHeightFixed : undefined;
    const workingHeight = fixed ?? maxHeight;

    const res = await nestInWorker({
      items: remaining,
      sheetWidth,
      sheetHeight: workingHeight,
      options,
      obstacles,
    });

    if (res.placements.length === 0) {
      // Nothing fits on a fresh full-height sheet → genuinely unplaceable.
      return { sheets: out, unplaceable: remaining.map((i) => i.id) };
    }

    let bottom = 0;
    for (const p of res.placements) bottom = Math.max(bottom, p.y + p.h);
    for (const o of obstacles) bottom = Math.max(bottom, o.bottom);

    out.push({
      heightIn: fixed ?? normalizeHeightIn(heights, bottom),
      placements: res.placements,
      stats: res.stats,
    });

    const overflow = new Set(res.overflowIds);
    remaining = remaining.filter((i) => overflow.has(i.id));
    slotIndex++;
  }

  return { sheets: out, unplaceable: remaining.map((i) => i.id) };
}
