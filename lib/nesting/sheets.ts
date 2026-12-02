import type {
  NestItem,
  NestOptions,
  NestPlacement,
  NestRequest,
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
  /**
   * How to run one packing pass.
   *
   * Injected rather than imported so this packer is not tied to a runtime: the
   * builder hands it the Web Worker client to keep the UI responsive, and the
   * API hands it runNest() directly, because a Node route has no worker and
   * does not need one. Both get the same arrangement out of the same engine.
   */
  nest: (request: NestRequest) => Promise<NestResult>;
}

/**
 * Greedy multi-sheet packer — the single place that decides both how artwork
 * is arranged AND how many sheets it takes.
 *
 * Every entry point shares it so they cannot disagree:
 *   - placing new copies   (hooks/usePlacement)
 *   - re-nesting a build   (hooks/useAutoNest)
 *   - the auto-build API   (lib/server/api/calc.ts)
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
  nest,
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

    const res = await nest({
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
    const next = remaining.filter((i) => overflow.has(i.id));

    // A pass that leaves the queue no shorter will never finish it, so stop
    // rather than open sheets until MAX_SHEETS. This fires when item ids are
    // not unique: overflowIds is matched by id, so copies sharing one are
    // indistinguishable and every copy looks overflowed. Capping it silently
    // produced 40 sheets and 960 copies for an order of 50.
    if (next.length >= remaining.length) {
      return { sheets: out, unplaceable: next.map((i) => i.id) };
    }

    remaining = next;
    slotIndex++;
  }

  return { sheets: out, unplaceable: remaining.map((i) => i.id) };
}
