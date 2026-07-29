import { and, eq } from "drizzle-orm";
import { requireAdminSession } from "@/lib/server/auth";
import { getDb, isDbConfigured } from "@/lib/server/db";
import {
  gangSheetProducts,
  gangSheetProductSizes,
  gangSheetProductTiers,
} from "@/lib/server/schema";
import { ApiError } from "./errors";
import * as v from "./validate";
import { getProductById, priceBuild, type Product } from "./products";

// Admin-side writes for the product catalogue.
//
// Sizes and tiers are edited as whole sets (replace-all) rather than row by
// row. The admin screen is a table the operator edits and saves, so shipping
// the final list is both simpler to reason about and free of the "which rows
// did they delete?" diffing that per-row endpoints need.

/** Guard every admin route. Throws 401 for anyone who is not an admin. */
export async function requireAdmin(): Promise<void> {
  if (!isDbConfigured()) {
    throw new ApiError("not_configured", "The database is not configured.");
  }
  const session = await requireAdminSession();
  if (!session) {
    throw new ApiError("unauthorized", "Admin access required.");
  }
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export interface ProductInput {
  slug: string;
  name: string;
  description: string | null;
  widthIn: number;
  dpi: 150 | 300;
  pricePerSqIn: number;
  minPriceCents: number;
  bleedIn: number;
  safeZoneIn: number;
  active: boolean;
  sortOrder: number;
}

export function productInput(body: Record<string, unknown>): ProductInput {
  const slug = v.str(body.slug, "slug", 120).trim().toLowerCase();
  if (!SLUG_RE.test(slug)) {
    throw new ApiError(
      "bad_request",
      "`slug` must be lowercase letters, digits and single hyphens (e.g. custom-sublimation-gang-sheets)."
    );
  }

  const dpiRaw = v.int(body.dpi ?? 300, "dpi", 1, 2400);
  if (dpiRaw !== 150 && dpiRaw !== 300) {
    throw new ApiError("bad_request", "`dpi` must be 150 or 300.");
  }

  return {
    slug,
    name: v.str(body.name, "name", 200).trim(),
    description:
      body.description == null ? null : v.str(body.description, "description", 2000),
    // 1"–120" covers every roll anyone prints gang sheets on.
    widthIn: v.num(body.widthIn, "widthIn", 1, 120),
    dpi: dpiRaw as 150 | 300,
    pricePerSqIn: v.num(body.pricePerSqIn ?? 0.014, "pricePerSqIn", 0, 100),
    minPriceCents: v.int(body.minPriceCents ?? 500, "minPriceCents", 0, 10_000_000),
    bleedIn: v.num(body.bleedIn ?? 0.125, "bleedIn", 0, 5),
    safeZoneIn: v.num(body.safeZoneIn ?? 0.25, "safeZoneIn", 0, 5),
    active: v.bool(body.active, "active", true),
    sortOrder: v.int(body.sortOrder ?? 0, "sortOrder", 0, 10_000),
  };
}

export interface SizeInput {
  heightIn: number;
  label: string | null;
  priceCents: number | null;
  active: boolean;
}

export function sizeInputs(raw: unknown): SizeInput[] {
  const arr = v.asArray(raw, "sizes");
  if (arr.length === 0) {
    throw new ApiError("unprocessable", "A product needs at least one size.");
  }
  if (arr.length > 200) {
    throw new ApiError("payload_too_large", "At most 200 sizes per product.");
  }

  const sizes = arr.map((item, i) => {
    const o = v.asObject(item, `sizes[${i}]`);
    return {
      heightIn: v.num(o.heightIn, `sizes[${i}].heightIn`, 1, 1200),
      label: o.label == null ? null : v.str(o.label, `sizes[${i}].label`, 120),
      // null = use the formula; a number = the admin's manual price.
      priceCents:
        o.priceCents == null
          ? null
          : v.int(o.priceCents, `sizes[${i}].priceCents`, 0, 10_000_000),
      active: v.bool(o.active, `sizes[${i}].active`, true),
    };
  });

  const seen = new Set<number>();
  for (const s of sizes) {
    if (seen.has(s.heightIn)) {
      throw new ApiError("unprocessable", `Duplicate size ${s.heightIn}".`);
    }
    seen.add(s.heightIn);
  }
  return sizes.sort((a, b) => a.heightIn - b.heightIn);
}

export interface TierInput {
  minQty: number;
  discount: number;
}

export function tierInputs(raw: unknown): TierInput[] {
  const arr = v.asArray(raw ?? [], "tiers");
  if (arr.length > 20) {
    throw new ApiError("payload_too_large", "At most 20 quantity tiers.");
  }

  const tiers = arr.map((item, i) => {
    const o = v.asObject(item, `tiers[${i}]`);
    return {
      minQty: v.int(o.minQty, `tiers[${i}].minQty`, 2, 100_000),
      // Stored as a rate: 0.15 = 15% off. Capped below 1 so a tier can never
      // make a sheet free.
      discount: v.num(o.discount, `tiers[${i}].discount`, 0, 0.95),
    };
  });

  const seen = new Set<number>();
  for (const t of tiers) {
    if (seen.has(t.minQty)) {
      throw new ApiError("unprocessable", `Duplicate tier at quantity ${t.minQty}.`);
    }
    seen.add(t.minQty);
  }
  return tiers.sort((a, b) => a.minQty - b.minQty);
}

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

export async function createProduct(input: ProductInput): Promise<string> {
  const db = getDb();

  const clash = await db
    .select({ id: gangSheetProducts.id })
    .from(gangSheetProducts)
    .where(eq(gangSheetProducts.slug, input.slug))
    .limit(1);
  if (clash[0]) {
    throw new ApiError("conflict", `A product with slug "${input.slug}" already exists.`);
  }

  const id = crypto.randomUUID();
  await db.insert(gangSheetProducts).values({
    id,
    slug: input.slug,
    name: input.name,
    description: input.description,
    widthIn: String(input.widthIn),
    dpi: input.dpi,
    pricePerSqIn: String(input.pricePerSqIn),
    minPriceCents: input.minPriceCents,
    bleedIn: String(input.bleedIn),
    safeZoneIn: String(input.safeZoneIn),
    active: input.active,
    sortOrder: input.sortOrder,
  });
  return id;
}

export async function updateProduct(id: string, input: ProductInput): Promise<void> {
  const db = getDb();

  const clash = await db
    .select({ id: gangSheetProducts.id })
    .from(gangSheetProducts)
    .where(eq(gangSheetProducts.slug, input.slug))
    .limit(1);
  if (clash[0] && clash[0].id !== id) {
    throw new ApiError("conflict", `A product with slug "${input.slug}" already exists.`);
  }

  const result = await db
    .update(gangSheetProducts)
    .set({
      slug: input.slug,
      name: input.name,
      description: input.description,
      widthIn: String(input.widthIn),
      dpi: input.dpi,
      pricePerSqIn: String(input.pricePerSqIn),
      minPriceCents: input.minPriceCents,
      bleedIn: String(input.bleedIn),
      safeZoneIn: String(input.safeZoneIn),
      active: input.active,
      sortOrder: input.sortOrder,
    })
    .where(eq(gangSheetProducts.id, id));

  const [header] = result as unknown as [{ affectedRows: number }];
  if (header?.affectedRows === 0) {
    // Zero rows can also mean "nothing changed", so confirm it actually exists.
    await getProductById(id);
  }
}

/** Replace a product's whole size list. */
export async function replaceSizes(productId: string, sizes: SizeInput[]): Promise<void> {
  const db = getDb();
  await getProductById(productId); // 404 if absent

  await db
    .delete(gangSheetProductSizes)
    .where(eq(gangSheetProductSizes.productId, productId));

  await db.insert(gangSheetProductSizes).values(
    sizes.map((s, i) => ({
      id: crypto.randomUUID(),
      productId,
      heightIn: String(s.heightIn),
      label: s.label,
      priceCents: s.priceCents,
      active: s.active,
      sortOrder: i + 1,
    }))
  );
}

/** Replace a product's whole tier ladder. */
export async function replaceTiers(productId: string, tiers: TierInput[]): Promise<void> {
  const db = getDb();
  await getProductById(productId);

  await db
    .delete(gangSheetProductTiers)
    .where(eq(gangSheetProductTiers.productId, productId));

  if (tiers.length === 0) return;

  await db.insert(gangSheetProductTiers).values(
    tiers.map((t) => ({
      id: crypto.randomUUID(),
      productId,
      minQty: t.minQty,
      discount: String(t.discount),
    }))
  );
}

export async function deleteProduct(id: string): Promise<void> {
  await getProductById(id);
  // Sizes and tiers cascade. Sessions and cart items keep their product_id: it
  // is deliberately not a foreign key, so a deleted product never destroys an
  // order — pricing just falls back (see resolveProduct).
  await getDb().delete(gangSheetProducts).where(eq(gangSheetProducts.id, id));
}

// ---------------------------------------------------------------------------
// Presentation
// ---------------------------------------------------------------------------

/** Admin view of a product: raw config plus the price each size resolves to. */
export function presentForAdmin(product: Product) {
  return {
    id: product.id,
    slug: product.slug,
    name: product.name,
    description: product.description,
    widthIn: product.widthIn,
    dpi: product.dpi,
    pricePerSqIn: product.pricePerSqIn,
    minPriceCents: product.minPriceCents,
    currency: product.currency,
    bleedIn: product.bleedIn,
    safeZoneIn: product.safeZoneIn,
    active: product.active,
    sizes: product.sizes
      .slice()
      .sort((a, b) => a.heightIn - b.heightIn)
      .map((s) => {
        const formulaCents = Math.max(
          product.minPriceCents,
          Math.round(product.widthIn * s.heightIn * product.pricePerSqIn * 100)
        );
        return {
          id: s.id,
          heightIn: s.heightIn,
          label: s.label,
          active: s.active,
          // What the admin typed (null = following the formula).
          priceCents: s.priceCents,
          // What the formula alone would charge — shown as the "reset to" value.
          formulaCents,
          // What a customer actually pays.
          effectiveCents: s.priceCents ?? formulaCents,
        };
      }),
    tiers: product.tiers
      .slice()
      .sort((a, b) => a.minQty - b.minQty)
      .map((t) => ({ minQty: t.minQty, discount: t.discount })),
  };
}

/** Worked example prices, so the admin sees the effect of a change at a glance. */
export function pricePreview(product: Product, quantities = [1, 5, 10, 25]) {
  const heights = product.sizes
    .filter((s) => s.active)
    .map((s) => s.heightIn)
    .sort((a, b) => a - b);
  const sample = heights.length
    ? [heights[0], heights[Math.floor(heights.length / 2)], heights[heights.length - 1]]
    : [];

  return sample.map((heightIn) => ({
    heightIn,
    byQuantity: quantities.map((quantity) => {
      const p = priceBuild(product, [heightIn], quantity);
      return {
        quantity,
        discount: p.discount,
        unitPriceCents: p.discountedUnitPriceCents,
        totalPriceCents: p.totalPriceCents,
      };
    }),
  }));
}

export { and };
