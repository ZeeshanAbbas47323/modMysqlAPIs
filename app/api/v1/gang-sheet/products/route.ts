import { corsHeaders, preflight } from "@/lib/server/api/cors";
import { handle, ok } from "@/lib/server/api/errors";
import {
  FALLBACK_PRODUCT,
  listActiveProducts,
  priceBuild,
  type Product,
} from "@/lib/server/api/products";
import { rateLimit } from "@/lib/server/api/rateLimit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// GET /api/v1/gang-sheet/products
//
// The catalogue the storefront renders its product page from: every active
// product, its roll width, its allowed heights, and the price of each size.
//
// Prices come from lib/server/api/products.ts — a size's admin-set override
// wins, otherwise area x rate floored at the product minimum. This route holds
// no pricing logic of its own.

export const OPTIONS = preflight;

function present(product: Product) {
  const sizes = product.sizes
    .filter((s) => s.active)
    .sort((a, b) => a.heightIn - b.heightIn)
    .map((size) => {
      const priced = priceBuild(product, [size.heightIn], 1);
      return {
        id: size.id,
        widthIn: product.widthIn,
        heightIn: size.heightIn,
        label: size.label ?? `${product.widthIn}" × ${size.heightIn}"`,
        areaSqIn: product.widthIn * size.heightIn,
        unitPriceCents: priced.unitPriceCents,
        unitPrice: priced.unitPriceCents / 100,
        /** True when an admin set this price by hand rather than the formula. */
        manualPrice: size.priceCents != null,
      };
    });

  return {
    id: product.id,
    slug: product.slug,
    name: product.name,
    description: product.description,
    currency: product.currency,
    // Width is fixed per product — only height varies.
    widthIn: product.widthIn,
    dpi: product.dpi,
    minHeightIn: sizes.length ? sizes[0].heightIn : null,
    maxHeightIn: sizes.length ? sizes[sizes.length - 1].heightIn : null,
    sizes,
    quantityTiers: product.tiers
      .slice()
      .sort((a, b) => a.minQty - b.minQty)
      .map((t) => ({
        minQty: t.minQty,
        discount: t.discount,
        label: `${Math.round(t.discount * 100)}% off ${t.minQty}+ copies`,
      })),
    printGuides: { bleedIn: product.bleedIn, safeZoneIn: product.safeZoneIn },
  };
}

export const GET = handle(async (req: Request) => {
  rateLimit(req, "read");

  const products = await listActiveProducts();
  const presented = products.map(present);

  // The product the legacy single-product keys describe. Falls back to the
  // first one only if the original DTF product has been removed.
  const legacy =
    presented.find((p) => p.slug === FALLBACK_PRODUCT.slug) ?? presented[0];

  return ok(
    {
      products: presented,
      // Resolutions the export step can rasterise at (independent of product).
      exportDpiOptions: [150, 300, 600],
      formats: ["png", "pdf"],

      // ── Backward compatibility ────────────────────────────────────────────
      // The original response was a single `product` + `sizes` for the one
      // hardcoded DTF sheet. Anything already reading those keys keeps working;
      // new callers should read `products[]`.
      //
      // These MUST describe the original DTF product specifically, not just
      // whichever product happens to sort first — an existing integration
      // reading `product.widthIn` expects 22.5, and a newly added 43" product
      // taking the top slot would silently change its answer.
      product: legacy
        ? {
            id: legacy.slug,
            name: legacy.name,
            description: legacy.description,
            currency: legacy.currency,
            widthIn: legacy.widthIn,
            minHeightIn: legacy.minHeightIn,
            maxHeightIn: legacy.maxHeightIn,
            heightStepIn: 12,
          }
        : null,
      sizes: legacy?.sizes ?? [],
      dpiOptions: [150, 300],
      quantityTiers: legacy?.quantityTiers ?? [],
      printGuides: legacy?.printGuides ?? { bleedIn: 0.125, safeZoneIn: 0.25 },
    },
    200,
    corsHeaders(req)
  );
});
