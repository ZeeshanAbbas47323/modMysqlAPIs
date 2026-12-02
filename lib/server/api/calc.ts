// Server-side bridge to the builder's OWN calculation modules.
//
// ── Read this before changing anything here ────────────────────────────────
// Not one formula in this file is original. Every number returned by the API
// comes out of the same functions the browser builder has always called:
//
//   layout / nesting  → lib/nesting/engine.ts  (runNest, requiredSheetHeight)
//   geometry / bounds → lib/units.ts           (elementAABB)
//   sheet utilisation → lib/sheetStats.ts      (sheetStats, projectTotals)
//   pricing           → lib/presets.ts         (calculatePrice, normalizeHeight)
//   pre-flight checks → lib/export/quality.ts  (runQualityChecks)
//
// Those modules are pure TypeScript with no DOM access, so they run unmodified
// under Node. This file only adapts shapes (server SessionAsset ⇄ builder
// LibraryAsset) and composes results. If a calculation looks wrong, fix it in
// the module above — never here.
//
// Deliberately NOT bridged: lib/text.ts (measureText) and lib/export/{render,
// png,pdf}.ts. Those need a canvas, so rasterisation stays in the browser and
// the finished files are uploaded to S3 (see the artifacts endpoints).

import { runNest, requiredSheetHeight } from "@/lib/nesting/engine";
import { packItemsIntoSheets } from "@/lib/nesting/sheets";
import type {
  NestItem,
  NestOptions,
  NestRequest,
  NestResult,
  ObstacleRect,
} from "@/lib/nesting/types";
import {
  calculatePrice,
  DEFAULT_SHEET,
  normalizeHeight,
  SHEET_WIDTH_IN,
  type PriceBreakdown,
} from "@/lib/presets";
import { runQualityChecks } from "@/lib/export/quality";
import type { QualityIssue } from "@/lib/export/types";
import { projectTotals, sheetStats, type SheetStats } from "@/lib/sheetStats";
import type { CanvasElement, Dpi, LibraryAsset, Sheet } from "@/lib/types";
import { elementAABB } from "@/lib/units";
import { ApiError } from "./errors";
import { priceBuild, type Product as ProductType } from "./products";
import type { SessionState } from "./sessionStore";
import type { SessionAsset } from "./validate";

/**
 * Adapt server assets to the LibraryAsset shape the builder's functions expect.
 *
 * `src` is the only field we cannot supply server-side (the bytes live in S3,
 * not in a data URL). Nothing in the bridged code paths reads it:
 * runQualityChecks touches only `id` and `naturalWidth`; estimateFileSize also
 * reads `sizeBytes`. The empty string keeps the type honest without inventing
 * data.
 */
function asLibraryAssets(assets: SessionAsset[]): LibraryAsset[] {
  return assets.map((a) => ({
    id: a.id,
    name: a.name,
    src: "",
    naturalWidth: a.naturalWidth,
    naturalHeight: a.naturalHeight,
    sizeBytes: a.sizeBytes,
    mimeType: a.mimeType,
    createdAt: a.createdAt,
    dpi: a.dpi,
    bgRemoved: a.bgRemoved,
    upscaled: a.upscaled,
    cropped: a.cropped,
    textRemoved: a.textRemoved,
  }));
}

export function findSheet(state: SessionState, sheetId: string): Sheet {
  const sheet = state.sheets.find((s) => s.id === sheetId);
  if (!sheet) throw new ApiError("not_found", `Sheet "${sheetId}" not found.`);
  return sheet;
}

// ---------------------------------------------------------------------------
// Stats — lib/sheetStats.ts
// ---------------------------------------------------------------------------

export interface StateStats {
  sheets: (SheetStats & { id: string; name: string })[];
  totals: ReturnType<typeof projectTotals>;
}

export function computeStats(state: SessionState): StateStats {
  return {
    sheets: state.sheets.map((sh) => ({
      id: sh.id,
      name: sh.name,
      ...sheetStats(sh), // lib/sheetStats.ts, unchanged
    })),
    totals: projectTotals(state.sheets), // lib/sheetStats.ts, unchanged
  };
}

// ---------------------------------------------------------------------------
// Pricing — lib/presets.ts
// ---------------------------------------------------------------------------

export interface SheetPrice extends PriceBreakdown {
  sheetId: string;
  name: string;
  widthIn: number;
  heightIn: number;
}

export interface PricingResult {
  quantity: number;
  currency: "USD";
  /** Per-sheet breakdown straight from calculatePrice(). */
  sheets: SheetPrice[];
  /** Σ per-sheet unit price — the price of one complete gang-sheet set. */
  unitPrice: number;
  /** Discount rate applied (identical across sheets: it depends only on qty). */
  discount: number;
  discountedUnitPrice: number;
  total: number;
  /** Money in cents, so the cart never has to round a float. */
  unitPriceCents: number;
  totalPriceCents: number;
  /** Set when the session is bound to a catalogue product. */
  productId?: string | null;
  productSlug?: string;
  productName?: string;
}

/**
 * Price a whole session.
 *
 * calculatePrice() prices ONE sheet at a given quantity. A session may hold
 * several sheets, so we call it once per sheet — with the same quantity, since
 * the shopper is buying N copies of the complete set — and sum the results.
 * This is composition, not a new formula: the per-square-inch rate, the $5
 * minimum, and the 5/10/25-copy discount tiers all remain in lib/presets.ts.
 */
export function computePricingForProduct(
  state: SessionState,
  quantity: number,
  product: ProductType
): PricingResult {
  const priced = priceBuild(
    product,
    state.sheets.map((sh) => sh.config.heightIn),
    quantity
  );

  return {
    quantity: priced.quantity,
    currency: "USD",
    sheets: state.sheets.map((sh, i) => {
      const line = priced.sheets[i];
      return {
        sheetId: sh.id,
        name: sh.name,
        widthIn: line.widthIn,
        heightIn: line.heightIn,
        unitPrice: line.unitPriceCents / 100,
        discount: priced.discount,
        discountedUnitPrice: line.discountedUnitPriceCents / 100,
        total: line.totalCents / 100,
      };
    }),
    unitPrice: priced.unitPriceCents / 100,
    discount: priced.discount,
    discountedUnitPrice: priced.discountedUnitPriceCents / 100,
    total: priced.totalPriceCents / 100,
    unitPriceCents: priced.discountedUnitPriceCents,
    totalPriceCents: priced.totalPriceCents,
    productId: priced.productId,
    productSlug: priced.productSlug,
    productName: priced.productName,
  };
}

/**
 * Legacy path: price a session that has no product, using the original
 * per-sheet calculatePrice() composition. Kept so an order placed before the
 * catalogue existed still prices to the same cent.
 */
export function computePricing(
  state: SessionState,
  quantity: number
): PricingResult {
  const qty = Math.max(1, Math.round(quantity) || 1);

  const sheets: SheetPrice[] = state.sheets.map((sh) => {
    const price = calculatePrice(
      sh.config.widthIn,
      sh.config.heightIn,
      qty
    ); // lib/presets.ts, unchanged
    return {
      sheetId: sh.id,
      name: sh.name,
      widthIn: sh.config.widthIn,
      heightIn: sh.config.heightIn,
      ...price,
    };
  });

  const unitPrice = sheets.reduce((sum, s) => sum + s.unitPrice, 0);
  const discountedUnitPrice = sheets.reduce(
    (sum, s) => sum + s.discountedUnitPrice,
    0
  );
  const total = sheets.reduce((sum, s) => sum + s.total, 0);
  // The tier depends only on quantity, so every sheet reports the same rate.
  const discount = sheets[0]?.discount ?? 0;

  return {
    quantity: qty,
    currency: "USD",
    sheets,
    unitPrice,
    discount,
    discountedUnitPrice,
    total,
    unitPriceCents: Math.round(discountedUnitPrice * 100),
    totalPriceCents: Math.round(total * 100),
  };
}

/**
 * Price a session, picking the right engine for it.
 *
 * A session bound to a catalogue product is priced from that product (formula
 * plus any per-size override the admin set). A session with no product — one
 * created before the catalogue existed — keeps the original lib/presets.ts
 * behaviour, so its price never moves.
 */
export async function computeSessionPricing(
  state: SessionState,
  quantity: number,
  productId: string | null | undefined
): Promise<PricingResult> {
  if (!productId) return computePricing(state, quantity);
  const { resolveProduct } = await import("./products");
  const product = await resolveProduct(productId);
  // resolveProduct falls back when the product was deleted; in that case the
  // fallback's numbers are identical to the legacy formula anyway.
  return computePricingForProduct(state, quantity, product);
}

// ---------------------------------------------------------------------------
// Validation — lib/export/quality.ts
// ---------------------------------------------------------------------------

export interface ValidationResult {
  valid: boolean;
  /** True when no `error`-severity issue is present (warnings are allowed). */
  exportable: boolean;
  sheets: { sheetId: string; name: string; issues: QualityIssue[] }[];
  /** De-duplicated by code across every sheet, most severe kept. */
  issues: QualityIssue[];
}

export function computeValidation(state: SessionState): ValidationResult {
  const assets = asLibraryAssets(state.assets);

  const perSheet = state.sheets.map((sh) => ({
    sheetId: sh.id,
    name: sh.name,
    issues: runQualityChecks(sh.elements, assets, sh.config), // unchanged
  }));

  // Same de-duplication the ExportModal does: one row per code, error wins.
  const byCode = new Map<string, QualityIssue>();
  for (const { issues } of perSheet) {
    for (const issue of issues) {
      const prev = byCode.get(issue.code);
      if (!prev || (prev.severity !== "error" && issue.severity === "error")) {
        byCode.set(issue.code, issue);
      }
    }
  }
  const issues = [...byCode.values()];
  const hasError = issues.some((i) => i.severity === "error");

  return {
    valid: issues.length === 0,
    exportable: !hasError,
    sheets: perSheet,
    issues,
  };
}

// ---------------------------------------------------------------------------
// Layout / nesting — lib/nesting/engine.ts
// ---------------------------------------------------------------------------

export const DEFAULT_NEST_OPTIONS: NestOptions = {
  mode: "compact",
  optimization: "balanced",
  allowRotation: true,
  spacing: 0.125,
  margin: 0.125,
  allowScale: false,
  minScale: 0.8,
  orientation: "smart",
};

/**
 * Build the nest request for one sheet.
 *
 * This mirrors hooks/useAutoNest.ts `buildRequest()` exactly — same packable
 * filter, same obstacle rects from locked elements, same `hash` string used for
 * duplicate grouping. Any drift here would make the API nest differently from
 * the UI, so keep the two in step.
 */
function buildNestRequest(
  sheet: Sheet,
  options: NestOptions,
  elementIds?: string[]
): NestRequest | null {
  const visible = sheet.elements.filter((e) => e.visible);

  const packable = visible.filter((e) =>
    elementIds ? elementIds.includes(e.id) && !e.locked : !e.locked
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
    sheetWidth: sheet.config.widthIn,
    sheetHeight: sheet.config.heightIn,
    options,
    obstacles,
  };
}

/**
 * Apply a nest result to a sheet's elements.
 *
 * Byte-for-byte the same transform as the store's `applyNestResult()`
 * (lib/store.ts): centre = placement origin + half size, uniform scale applied
 * to both dimensions, +90° rotation when the packer rotated the item, and
 * overflow parked in a column to the right of the sheet.
 */
function applyNestResult(
  sheet: Sheet,
  result: NestResult
): CanvasElement[] {
  const byId = new Map(result.placements.map((p) => [p.id, p]));
  const scale = result.stats.scale;

  let overflowY = 0.5;
  const overflowPos = new Map<string, { x: number; y: number }>();
  for (const id of result.overflowIds) {
    const el = sheet.elements.find((e) => e.id === id);
    if (!el) continue;
    const box = elementAABB(el);
    overflowPos.set(id, {
      x: sheet.config.widthIn + 1 + box.width / 2,
      y: overflowY + box.height / 2,
    });
    overflowY += box.height + 0.5;
  }

  return sheet.elements.map((e) => {
    const p = byId.get(e.id);
    if (p) {
      return {
        ...e,
        x: p.x + p.w / 2,
        y: p.y + p.h / 2,
        widthIn: e.widthIn * scale,
        heightIn: e.heightIn * scale,
        rotation: e.rotation + (p.rotated ? 90 : 0),
      };
    }
    const o = overflowPos.get(e.id);
    return o ? { ...e, x: o.x, y: o.y } : e;
  });
}

export interface LayoutResult {
  sheet: Sheet;
  stats: NestResult["stats"] | null;
  overflowIds: string[];
  /** Height the sheet would need to fit everything, normalised to a valid size. */
  suggestedHeightIn: number | null;
}

/**
 * Re-run auto-nest for one sheet and return the repositioned sheet.
 * The caller decides whether to persist it.
 */
export function computeLayout(
  sheet: Sheet,
  options: Partial<NestOptions> = {},
  elementIds?: string[]
): LayoutResult {
  const opts: NestOptions = { ...DEFAULT_NEST_OPTIONS, ...options };
  const request = buildNestRequest(sheet, opts, elementIds);

  if (!request) {
    return {
      sheet,
      stats: null,
      overflowIds: [],
      suggestedHeightIn: null,
    };
  }

  const result = runNest(request); // lib/nesting/engine.ts, unchanged
  const elements = applyNestResult(sheet, result);

  // When items overflow, tell the caller how tall the sheet needs to be. The
  // height itself comes from requiredSheetHeight(); normalizeHeight() then
  // snaps it to the nearest legal 12" step, exactly as setSheet() does.
  const suggestedHeightIn =
    result.overflowIds.length > 0
      ? normalizeHeight(requiredSheetHeight(request))
      : null;

  return {
    sheet: { ...sheet, elements },
    stats: result.stats,
    overflowIds: result.overflowIds,
    suggestedHeightIn,
  };
}

/** Smallest legal sheet height that fits the sheet's current contents. */
export function computeRequiredHeight(
  sheet: Sheet,
  options: Partial<NestOptions> = {}
): number | null {
  const request = buildNestRequest(sheet, {
    ...DEFAULT_NEST_OPTIONS,
    ...options,
  });
  if (!request) return null;
  return normalizeHeight(requiredSheetHeight(request));
}

// ---------------------------------------------------------------------------
// Catalogue — lib/presets.ts
// ---------------------------------------------------------------------------

export { SHEET_WIDTH_IN };

// ---------------------------------------------------------------------------
// Auto-build — lib/nesting/sheets.ts
// ---------------------------------------------------------------------------

/** One design, the size it prints at, and how many copies are wanted. */
export interface AutoBuildSpec {
  assetId: string;
  widthIn: number;
  heightIn: number;
  quantity: number;
}

export interface AutoBuildResult {
  sheets: Sheet[];
  /** Specs that could not be placed even on a full-height empty sheet. */
  unplaceable: AutoBuildSpec[];
  stats: { sheetCount: number; placed: number; requested: number };
}

/**
 * Item ids carry their spec's index AND a unique suffix, mirroring
 * hooks/usePlacement.ts exactly.
 *
 * The suffix is load-bearing, not decoration. packItemsIntoSheets() decides
 * what still needs a sheet with `overflowIds.has(item.id)`, so copies sharing
 * an id are indistinguishable there: one copy overflowing marks every copy as
 * overflowed, the remaining list never shrinks, and the packer keeps opening
 * sheets until it hits MAX_SHEETS — 40 sheets and 960 copies for an order of
 * 50.
 */
const specItemId = (index: number) => `s${index}#${crypto.randomUUID()}`;
const specIndexOf = (id: string) => parseInt(id.slice(1).split("#")[0], 10);

/**
 * Lay out copies of one or more designs across as many sheets as they need.
 *
 * This is the "upload artwork, say how big and how many, get a finished sheet"
 * path. It is the same packer the builder's Auto Build button uses — the one
 * that packs each sheet at the product's tallest size before opening another,
 * then shrinks it to the smallest legal height that still holds the result —
 * so the API and the UI cannot produce different layouts for the same request.
 *
 * Runs runNest() directly: a route has no Web Worker, and the engine is pure.
 */
export async function computeAutoBuild(
  specs: AutoBuildSpec[],
  params: {
    sheetWidth: number;
    heights: readonly number[];
    dpi: Dpi;
    assets: SessionAsset[];
    options?: Partial<NestOptions>;
    sheetName?: (index: number) => string;
  }
): Promise<AutoBuildResult> {
  const requested = specs.reduce((n, s) => n + s.quantity, 0);
  if (specs.length === 0 || requested === 0) {
    return { sheets: [], unplaceable: [], stats: { sheetCount: 0, placed: 0, requested: 0 } };
  }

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

  const options: NestOptions = { ...DEFAULT_NEST_OPTIONS, ...(params.options ?? {}) };
  const packed = await packItemsIntoSheets({
    items,
    sheetWidth: params.sheetWidth,
    heights: params.heights,
    // Nothing is pinned: every sheet is built from scratch.
    slots: [],
    options,
    nest: async (request) => runNest(request),
  });

  const byId = new Map(params.assets.map((a) => [a.id, a]));
  let placed = 0;

  const sheets: Sheet[] = packed.sheets.map((sh, index) => {
    const elements: CanvasElement[] = [];
    for (const p of sh.placements) {
      const spec = specs[specIndexOf(p.id)];
      if (!spec) continue;
      const asset = byId.get(spec.assetId);
      elements.push({
        id: crypto.randomUUID(),
        type: "image",
        assetId: spec.assetId,
        name: asset?.name ?? spec.assetId,
        // Placements are top-left boxes; elements are centre-origin.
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
      });
      placed++;
    }
    return {
      id: crypto.randomUUID(),
      name: params.sheetName?.(index) ?? `Sheet ${index + 1}`,
      config: {
        ...DEFAULT_SHEET,
        widthIn: params.sheetWidth,
        heightIn: sh.heightIn,
        dpi: params.dpi,
      },
      elements,
    };
  });

  // Report what was asked for but never placed, as specs rather than item ids.
  const shortfall = new Map<number, number>();
  for (const id of packed.unplaceable) {
    const i = specIndexOf(id);
    shortfall.set(i, (shortfall.get(i) ?? 0) + 1);
  }
  const unplaceable: AutoBuildSpec[] = [...shortfall.entries()]
    .map(([i, qty]) => (specs[i] ? { ...specs[i], quantity: qty } : null))
    .filter((s): s is AutoBuildSpec => s !== null);

  return {
    sheets,
    unplaceable,
    stats: { sheetCount: sheets.length, placed, requested },
  };
}
