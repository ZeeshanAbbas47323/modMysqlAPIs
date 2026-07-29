import { asc, eq, inArray } from "drizzle-orm";
import { getDb, isDbConfigured } from "@/lib/server/db";
import {
  gangSheetProducts,
  gangSheetProductSizes,
  gangSheetProductTiers,
  type GangSheetProductRow,
} from "@/lib/server/schema";
import {
  MAX_SHEET_IN,
  MIN_SHEET_IN,
  QUANTITY_TIERS,
  SHEET_HEIGHTS,
  SHEET_WIDTH_IN,
  calculatePrice,
} from "@/lib/presets";
import { ApiError } from "./errors";

// Product catalogue + the pricing rules that hang off it.
//
// ── Pricing model ──────────────────────────────────────────────────────────
// A size's price is resolved in this order:
//
//   1. `price_cents` on the size row — the admin's manual override. Wins.
//   2. area x `price_per_sq_in`, floored at `min_price_cents` — the formula.
//
// Then the product's own quantity tiers apply a discount. That is exactly the
// "formula plus per-size override" model, and it needs only one nullable column.
//
// ── Backward compatibility ─────────────────────────────────────────────────
// Sessions created before products existed have `product_id = NULL`. Those fall
// back to FALLBACK_PRODUCT, whose numbers are lifted from lib/presets.ts, so an
// order placed last week still prices to the same cent today. The seed in
// migration 002 gives the DTF product identical values, which is why moving a
// session onto a product changes nothing.

/** Resolved product, with sizes and tiers, ready to price against. */
export interface Product {
  id: string | null;
  slug: string;
  name: string;
  description: string | null;
  widthIn: number;
  dpi: number;
  pricePerSqIn: number;
  minPriceCents: number;
  currency: string;
  bleedIn: number;
  safeZoneIn: number;
  active: boolean;
  sizes: ProductSize[];
  tiers: ProductTier[];
}

export interface ProductSize {
  id: string | null;
  heightIn: number;
  label: string | null;
  /** Manual override in cents; null = use the formula. */
  priceCents: number | null;
  active: boolean;
}

export interface ProductTier {
  minQty: number;
  /** 0.15 = 15% off. */
  discount: number;
}

/**
 * The implicit product every pre-product session is priced against.
 *
 * Every number here comes from lib/presets.ts — this is a description of the
 * existing behaviour, not a new pricing decision.
 */
export const FALLBACK_PRODUCT: Product = {
  id: null,
  slug: "build-your-own-gangsheet",
  name: "Build Your Own Gang Sheet",
  description: "DTF gang sheet printed on a 22.5 inch roll.",
  widthIn: SHEET_WIDTH_IN,
  dpi: 300,
  pricePerSqIn: 0.014,
  minPriceCents: 500,
  currency: "USD",
  bleedIn: 0.125,
  safeZoneIn: 0.25,
  active: true,
  sizes: SHEET_HEIGHTS.map((heightIn) => ({
    id: null,
    heightIn,
    label: null,
    priceCents: null,
    active: true,
  })),
  tiers: QUANTITY_TIERS.map((t) => ({ minQty: t.minQty, discount: t.discount })),
};

// ---------------------------------------------------------------------------
// Loading
// ---------------------------------------------------------------------------

function toProduct(
  row: GangSheetProductRow,
  sizes: ProductSize[],
  tiers: ProductTier[]
): Product {
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    description: row.description,
    widthIn: Number(row.widthIn),
    dpi: row.dpi,
    pricePerSqIn: Number(row.pricePerSqIn),
    minPriceCents: row.minPriceCents,
    currency: row.currency,
    bleedIn: Number(row.bleedIn),
    safeZoneIn: Number(row.safeZoneIn),
    active: row.active,
    sizes,
    tiers,
  };
}

/** Load products by id (or all when `ids` is omitted), with sizes and tiers. */
async function loadProducts(ids?: string[]): Promise<Product[]> {
  const db = getDb();

  const rows = ids
    ? ids.length
      ? await db.select().from(gangSheetProducts).where(inArray(gangSheetProducts.id, ids))
      : []
    : await db.select().from(gangSheetProducts).orderBy(asc(gangSheetProducts.sortOrder));

  if (rows.length === 0) return [];

  const productIds = rows.map((r) => r.id);
  const [sizeRows, tierRows] = await Promise.all([
    db
      .select()
      .from(gangSheetProductSizes)
      .where(inArray(gangSheetProductSizes.productId, productIds))
      .orderBy(asc(gangSheetProductSizes.sortOrder)),
    db
      .select()
      .from(gangSheetProductTiers)
      .where(inArray(gangSheetProductTiers.productId, productIds))
      .orderBy(asc(gangSheetProductTiers.minQty)),
  ]);

  return rows.map((row) =>
    toProduct(
      row,
      sizeRows
        .filter((s) => s.productId === row.id)
        .map((s) => ({
          id: s.id,
          heightIn: Number(s.heightIn),
          label: s.label,
          priceCents: s.priceCents,
          active: s.active,
        })),
      // Highest minQty first, so `find` picks the best tier the shopper earned —
      // the same order QUANTITY_TIERS uses in lib/presets.ts.
      tierRows
        .filter((t) => t.productId === row.id)
        .map((t) => ({ minQty: t.minQty, discount: Number(t.discount) }))
        .sort((a, b) => b.minQty - a.minQty)
    )
  );
}

/** Every product, active and inactive, for the admin screen. */
export async function listAllProducts(): Promise<Product[]> {
  if (!isDbConfigured()) return [FALLBACK_PRODUCT];
  return loadProducts();
}

/** Active products only, for the public catalogue. */
export async function listActiveProducts(): Promise<Product[]> {
  if (!isDbConfigured()) return [FALLBACK_PRODUCT];
  const all = await loadProducts();
  const active = all.filter((p) => p.active);
  // A database with no catalogue yet still has to sell something.
  return active.length > 0 ? active : [FALLBACK_PRODUCT];
}

/** One product by id. Throws 404 when it does not exist. */
export async function getProductById(id: string): Promise<Product> {
  const [product] = await loadProducts([id]);
  if (!product) throw new ApiError("not_found", `Product "${id}" not found.`);
  return product;
}

/**
 * Resolve the product a session is priced against.
 *
 * `null` productId means the session predates the catalogue, so it keeps the
 * original hardcoded behaviour rather than silently adopting whatever the
 * admin has configured since.
 */
export async function resolveProduct(
  productId: string | null | undefined
): Promise<Product> {
  if (!productId) return FALLBACK_PRODUCT;
  if (!isDbConfigured()) return FALLBACK_PRODUCT;
  try {
    return await getProductById(productId);
  } catch {
    // A deleted product must not break an in-flight session or an old order.
    console.warn(`[api/v1] product ${productId} missing — using fallback pricing`);
    return FALLBACK_PRODUCT;
  }
}

/** Find a product by slug or id. Used when the storefront opens a session. */
export async function findProduct(ref: string): Promise<Product> {
  if (!isDbConfigured()) return FALLBACK_PRODUCT;

  const db = getDb();
  const bySlug = await db
    .select()
    .from(gangSheetProducts)
    .where(eq(gangSheetProducts.slug, ref))
    .limit(1);

  const id = bySlug[0]?.id ?? ref;
  const [product] = await loadProducts([id]);
  if (!product) {
    throw new ApiError("not_found", `Product "${ref}" not found.`, {
      hint: "Use the slug or id from GET /api/v1/gang-sheet/products.",
    });
  }
  if (!product.active) {
    throw new ApiError("unprocessable", `Product "${product.slug}" is not available.`);
  }
  return product;
}

// ---------------------------------------------------------------------------
// Pricing
// ---------------------------------------------------------------------------

/** Legal heights for a product, ascending. */
export function allowedHeights(product: Product): number[] {
  return product.sizes
    .filter((s) => s.active)
    .map((s) => s.heightIn)
    .sort((a, b) => a - b);
}

/**
 * Snap a height to the nearest legal size for this product.
 *
 * Mirrors `normalizeHeight()` in lib/presets.ts, but reads the ladder from the
 * product instead of the hardcoded 12" steps: the smallest size that fits,
 * clamped to the product's own minimum and maximum.
 */
export function normalizeHeightFor(product: Product, heightIn: number): number {
  const heights = allowedHeights(product);
  if (heights.length === 0) return heightIn;

  const min = heights[0];
  const max = heights[heights.length - 1];
  if (heightIn <= min) return min;
  if (heightIn >= max) return max;
  return heights.find((h) => h >= heightIn - 1e-6) ?? max;
}

/** True when the height is exactly one of the product's sizes. */
export function isAllowedHeight(product: Product, heightIn: number): boolean {
  return allowedHeights(product).some((h) => Math.abs(h - heightIn) < 1e-6);
}

/**
 * Price ONE sheet of this product, before quantity discount, in cents.
 *
 * Manual override wins; otherwise area x rate, floored at the minimum.
 */
export function sheetPriceCents(product: Product, heightIn: number): number {
  const size = product.sizes.find(
    (s) => Math.abs(s.heightIn - heightIn) < 1e-6
  );

  if (size && size.priceCents != null) return size.priceCents;

  const area = product.widthIn * heightIn;
  const formula = Math.round(area * product.pricePerSqIn * 100);
  return Math.max(product.minPriceCents, formula);
}

/** The discount rate earned at this quantity. Tiers are stored highest-first. */
export function discountFor(product: Product, quantity: number): number {
  return product.tiers.find((t) => quantity >= t.minQty)?.discount ?? 0;
}

export interface SheetPriceBreakdown {
  heightIn: number;
  widthIn: number;
  /** True when an admin-set price was used instead of the formula. */
  manualOverride: boolean;
  unitPriceCents: number;
  discountedUnitPriceCents: number;
  totalCents: number;
}

export interface ProductPricing {
  productId: string | null;
  productSlug: string;
  productName: string;
  currency: string;
  quantity: number;
  discount: number;
  sheets: SheetPriceBreakdown[];
  unitPriceCents: number;
  discountedUnitPriceCents: number;
  totalPriceCents: number;
  /** Decimal mirrors for display. Never use these for money arithmetic. */
  unitPrice: number;
  discountedUnitPrice: number;
  total: number;
}

/**
 * Price a whole build: N copies of a set of sheets.
 *
 * Each sheet is priced individually and summed, then the quantity discount is
 * applied — the same composition the original single-product code used, now
 * reading its inputs from the product.
 *
 * All arithmetic is in integer cents. Rounding happens once, per sheet, at the
 * discount step; summing rounded values keeps the total exactly equal to what a
 * customer sees on the line items.
 */
export function priceBuild(
  product: Product,
  heights: number[],
  quantity: number
): ProductPricing {
  const qty = Math.max(1, Math.round(quantity) || 1);
  const discount = discountFor(product, qty);

  const sheets: SheetPriceBreakdown[] = heights.map((heightIn) => {
    const size = product.sizes.find((s) => Math.abs(s.heightIn - heightIn) < 1e-6);
    const unitPriceCents = sheetPriceCents(product, heightIn);
    const discountedUnitPriceCents = Math.round(unitPriceCents * (1 - discount));
    return {
      heightIn,
      widthIn: product.widthIn,
      manualOverride: Boolean(size && size.priceCents != null),
      unitPriceCents,
      discountedUnitPriceCents,
      totalCents: discountedUnitPriceCents * qty,
    };
  });

  const unitPriceCents = sheets.reduce((n, s) => n + s.unitPriceCents, 0);
  const discountedUnitPriceCents = sheets.reduce(
    (n, s) => n + s.discountedUnitPriceCents,
    0
  );
  const totalPriceCents = sheets.reduce((n, s) => n + s.totalCents, 0);

  return {
    productId: product.id,
    productSlug: product.slug,
    productName: product.name,
    currency: product.currency,
    quantity: qty,
    discount,
    sheets,
    unitPriceCents,
    discountedUnitPriceCents,
    totalPriceCents,
    unitPrice: unitPriceCents / 100,
    discountedUnitPrice: discountedUnitPriceCents / 100,
    total: totalPriceCents / 100,
  };
}

// ---------------------------------------------------------------------------
// Parity check
// ---------------------------------------------------------------------------

/**
 * Confirms the new engine reproduces lib/presets.ts `calculatePrice()` for the
 * fallback product. Used by the test suite; exported so a deployment can assert
 * it too. Any drift here means a live order would reprice — which must not
 * happen silently.
 */
export function fallbackParityMismatch(): string[] {
  const problems: string[] = [];
  const quantities = [1, 4, 5, 9, 10, 24, 25, 100];

  for (const heightIn of [MIN_SHEET_IN, 36, 96, MAX_SHEET_IN]) {
    for (const qty of quantities) {
      const legacy = calculatePrice(SHEET_WIDTH_IN, heightIn, qty);
      const next = priceBuild(FALLBACK_PRODUCT, [heightIn], qty);

      const legacyUnitCents = Math.round(legacy.unitPrice * 100);
      if (next.unitPriceCents !== legacyUnitCents) {
        problems.push(
          `unit price ${heightIn}" x${qty}: legacy ${legacyUnitCents} vs ${next.unitPriceCents}`
        );
      }
      if (next.discount !== legacy.discount) {
        problems.push(
          `discount ${heightIn}" x${qty}: legacy ${legacy.discount} vs ${next.discount}`
        );
      }
    }
  }
  return problems;
}
