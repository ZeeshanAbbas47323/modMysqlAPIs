"use client";

import { useCallback, useState } from "react";
import { uid } from "@/lib/id";
import { nestInWorker } from "@/lib/nesting/client";
import { packItemsIntoSheets } from "@/lib/nesting/sheets";
import type {
  NestItem,
  NestOptions,
  NestPlacement,
  ObstacleRect,
} from "@/lib/nesting/types";
import { SAFE_ZONE_IN, SHEET_HEIGHTS } from "@/lib/presets";
import { useBuilder, type SheetBuild } from "@/lib/store";
import type { CanvasElement, ImageElement, PlacementSpec } from "@/lib/types";
import { elementAABB } from "@/lib/units";

const PLACE_SPACING_IN = 0.125;

/**
 * Nest options for placement.
 *
 * These MUST match what the Auto-Nest panel sends for the same sheet, or
 * "Place on sheet" lays artwork out one way and the customer's first press of
 * "Nest all" visibly shuffles it. The margin in particular is not cosmetic:
 * with the safe zone on, Nest all insets everything by SAFE_ZONE_IN and
 * placement used to ignore it entirely.
 */
function nestOptions(): NestOptions {
  const { sheet } = useBuilder.getState();
  return {
    mode: "compact",
    optimization: "maximum",
    allowRotation: true,
    orientation: "smart",
    spacing: PLACE_SPACING_IN,
    margin: sheet.showSafeZone ? SAFE_ZONE_IN : 0,
    allowScale: false,
    minScale: 1,
  };
}

/**
 * The height ladder in force — the product's sizes, or the built-in DTF steps.
 *
 * Packing used to hardcode the DTF ladder's 300" ceiling. On a 43" sublimation
 * product (which tops out at 94") that produced a layout 300" deep, which
 * commitBuild then snapped back to 94" — silently leaving most of the artwork
 * hanging off the bottom of the sheet.
 */
function ladder(): { heights: readonly number[]; max: number } {
  const { product } = useBuilder.getState();
  const heights =
    product && product.heights.length > 0 ? product.heights : SHEET_HEIGHTS;
  return { heights, max: heights[heights.length - 1] };
}

/** Item ids carry their origin so a placement can be mapped back. */
const specItemId = (index: number) => `s${index}#${uid()}`;
const elementItemId = (elementId: string) => `e#${elementId}`;

/**
 * Every rectangle that takes part in one packing run: one item per new copy,
 * plus one per movable design already on the sheet.
 *
 * Existing artwork is packed rather than treated as an immovable obstacle.
 * That is what makes the sheet count minimal — if the new copies only fit by
 * re-flowing what is already there, re-flow it, instead of starting a sheet.
 * Locked designs are excluded by the caller and stay obstacles.
 */
function buildItems(
  specs: PlacementSpec[],
  movable: CanvasElement[]
): NestItem[] {
  const items: NestItem[] = [];
  specs.forEach((spec, index) => {
    for (let i = 0; i < spec.quantity; i++) {
      items.push({
        id: specItemId(index),
        w: spec.widthIn,
        h: spec.heightIn,
        hash: `${spec.assetId}|${spec.widthIn.toFixed(3)}x${spec.heightIn.toFixed(3)}`,
      });
    }
  });
  for (const el of movable) {
    const box = elementAABB(el);
    items.push({
      id: elementItemId(el.id),
      w: box.width,
      h: box.height,
      hash: `${el.type === "image" ? el.assetId : "text:" + el.id}|${box.width.toFixed(3)}x${box.height.toFixed(3)}`,
    });
  }
  return items;
}

/** Resolve the placement spec an item id was generated from. */
function specForPlacement(
  id: string,
  specs: PlacementSpec[]
): PlacementSpec | undefined {
  const index = parseInt(id.slice(1).split("#")[0], 10);
  return Number.isFinite(index) ? specs[index] : undefined;
}

function obstacleFor(el: CanvasElement): ObstacleRect {
  const b = elementAABB(el);
  return { left: b.left, top: b.top, right: b.right, bottom: b.bottom };
}

function obstaclesFrom(elements: CanvasElement[]): ObstacleRect[] {
  return elements.filter((e) => e.visible).map(obstacleFor);
}

/**
 * Turn nest placements into canvas elements: a brand-new image for a spec
 * item, or the existing design moved into its new slot for an element item.
 * Positioning matches store.applyNestResult so a placement and a "Nest all"
 * put the same rectangle in the same place.
 */
function placementsToElements(
  placements: NestPlacement[],
  specs: PlacementSpec[],
  movableById: Map<string, CanvasElement>
): CanvasElement[] {
  const { assets } = useBuilder.getState();
  const els: CanvasElement[] = [];
  for (const p of placements) {
    if (p.id.startsWith("e#")) {
      const existing = movableById.get(p.id.slice(2));
      if (!existing) continue;
      els.push({
        ...existing,
        x: p.x + p.w / 2,
        y: p.y + p.h / 2,
        rotation: existing.rotation + (p.rotated ? 90 : 0),
      });
      continue;
    }
    const spec = specForPlacement(p.id, specs);
    const asset = spec ? assets.find((a) => a.id === spec.assetId) : undefined;
    if (!spec || !asset) continue;
    const el: ImageElement = {
      id: uid(),
      type: "image",
      assetId: spec.assetId,
      name: asset.name,
      x: p.x + p.w / 2,
      y: p.y + p.h / 2,
      widthIn: spec.widthIn,
      heightIn: spec.heightIn,
      rotation: p.rotated ? 90 : 0,
      flipX: false,
      flipY: false,
      opacity: 1,
      locked: false,
      visible: true,
    };
    els.push(el);
  }
  return els;
}

/**
 * Gather everything that takes part in a packing run across the WHOLE build.
 *
 * Placement used to look only at the active sheet, so copies could spill onto
 * a new sheet while an earlier one still had room. Feeding every sheet in means
 * allocation is decided once, globally, with the minimum number of sheets.
 */
function buildSnapshot() {
  const { sheets, product } = useBuilder.getState();
  const heights =
    product && product.heights.length > 0 ? product.heights : SHEET_HEIGHTS;
  return {
    sheets,
    heights,
    sheetWidth: sheets[0].config.widthIn,
    // Locked and hidden designs never move; they hold their sheet open.
    pinnedPerSheet: sheets.map((sh) =>
      sh.elements.filter((e) => e.locked || !e.visible)
    ),
    movable: sheets.flatMap((sh) =>
      sh.elements.filter((e) => !e.locked && e.visible)
    ),
  };
}

export function usePlacement() {
  const [busy, setBusy] = useState(false);

  /**
   * Place copies into the build.
   *
   * New copies AND every movable design already on ANY sheet go into a single
   * packing run, so the arrangement and the sheet count are decided together.
   * A new sheet only appears once the open ones are packed to their tallest
   * allowed size and something still does not fit. Locked and hidden designs
   * are the exception: they keep their position and are packed around.
   */
  const place = async (specs: PlacementSpec[], failure: string) => {
    setBusy(true);
    try {
      const snap = buildSnapshot();
      const items = buildItems(specs, snap.movable);
      if (items.length === 0) return;

      const packed = await packItemsIntoSheets({
        items,
        sheetWidth: snap.sheetWidth,
        heights: snap.heights,
        slots: snap.pinnedPerSheet.map((list) => list.map(obstacleFor)),
        options: nestOptions(),
        nest: nestInWorker,
      });

      commitPacked(packed, specs, snap, failure);
    } catch (err) {
      reportError(err, failure);
    } finally {
      setBusy(false);
    }
  };

  const placeAssets = useCallback(
    (specs: PlacementSpec[]) => place(specs, "Placement failed"),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    []
  );

  /**
   * DripApps-style Auto Build: auto-size sheets to the smallest fit and split
   * into multiple sheets when the batch exceeds the maximum height.
   */
  const autoBuild = useCallback(
    (specs: PlacementSpec[]) => place(specs, "Auto Build failed"),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    []
  );

  /** Fill the remaining free space of the current sheet with copies of one design. */
  const autoFill = useCallback(async (elementId: string) => {
    const { elements, sheet, pushToast } = useBuilder.getState();
    const source = elements.find((e) => e.id === elementId);
    if (!source || source.type !== "image") return;
    setBusy(true);
    try {
      const box = elementAABB(source);
      const itemArea = Math.max(0.01, box.width * box.height);
      const maxCopies = Math.min(
        800,
        Math.floor((sheet.widthIn * sheet.heightIn) / itemArea) + 4
      );
      if (maxCopies <= 0) {
        pushToast("warning", "The design is larger than the sheet.");
        return;
      }
      const spec: PlacementSpec = {
        assetId: source.assetId,
        widthIn: box.width,
        heightIn: box.height,
        quantity: maxCopies,
      };
      const res = await nestInWorker({
        items: buildItems([spec], []),
        sheetWidth: sheet.widthIn,
        sheetHeight: sheet.heightIn,
        options: { ...nestOptions(), allowRotation: false },
        obstacles: obstaclesFrom(elements),
      });
      const els: CanvasElement[] = res.placements.map((p) => ({
        ...source,
        id: uid(),
        x: p.x + p.w / 2,
        y: p.y + p.h / 2,
        locked: false,
      }));
      if (els.length === 0) {
        pushToast("warning", "No room left on the sheet for more copies.");
        return;
      }
      const store = useBuilder.getState();
      store.addElements(els);
      store.pushToast(
        "success",
        `Filled the sheet with ${els.length} more cop${els.length === 1 ? "y" : "ies"}`
      );
    } catch (err) {
      reportError(err, "Auto Fill failed");
    } finally {
      setBusy(false);
    }
  }, []);

  return { placeAssets, autoBuild, autoFill, busy };
}

// ---------------------------------------------------------------------------
// shared commit + error helpers
// ---------------------------------------------------------------------------
function commitPacked(
  packed: Awaited<ReturnType<typeof packItemsIntoSheets>>,
  specs: PlacementSpec[],
  snap: ReturnType<typeof buildSnapshot>,
  failure: string
) {
  const store = useBuilder.getState();
  if (packed.sheets.length === 0) {
    store.pushToast(
      "warning",
      "Nothing could be placed — the designs are larger than a sheet."
    );
    return;
  }

  const movableById = new Map(snap.movable.map((e) => [e.id, e]));
  // A sheet holding pinned artwork has to survive even if nothing packs onto it.
  const lastPinned = snap.pinnedPerSheet.reduce(
    (last, list, i) => (list.length > 0 ? i : last),
    -1
  );
  const count = Math.max(packed.sheets.length, lastPinned + 1);

  const builds: SheetBuild[] = [];
  for (let i = 0; i < count; i++) {
    const sheet = packed.sheets[i];
    const pinned = snap.pinnedPerSheet[i] ?? [];
    builds.push({
      heightIn:
        sheet?.heightIn ?? snap.sheets[i]?.config.heightIn ?? snap.heights[0],
      elements: [
        ...pinned,
        ...(sheet
          ? placementsToElements(sheet.placements, specs, movableById)
          : []),
      ],
    });
  }

  store.rebuildSheets(builds);

  const added = specs.reduce((n, sp) => n + sp.quantity, 0);
  const unplaceable = packed.unplaceable.length;
  const sheetWord = builds.length === 1 ? "sheet" : "sheets";
  if (unplaceable > 0) {
    store.pushToast(
      "warning",
      `Placed ${added - unplaceable} of ${added} designs across ${builds.length} ${sheetWord}; ${unplaceable} could not fit even at ${ladder().max}". (${failure === "Auto Build failed" ? "Auto Build" : "Place"})`
    );
  } else {
    store.pushToast(
      "success",
      `Placed ${added} designs across ${builds.length} ${sheetWord}.`
    );
  }
}

function reportError(err: unknown, fallback: string) {
  useBuilder
    .getState()
    .pushToast("error", err instanceof Error ? err.message : fallback);
}
