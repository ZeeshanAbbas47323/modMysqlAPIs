import { corsHeaders, preflight } from "@/lib/server/api/cors";
import { handle, ok } from "@/lib/server/api/errors";
import { rateLimit } from "@/lib/server/api/rateLimit";
import {
  BLEED_IN,
  QUANTITY_TIERS,
  SAFE_ZONE_IN,
  SHEET_HEIGHTS,
  SHEET_WIDTH_IN,
  calculatePrice,
} from "@/lib/presets";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// GET /api/v1/gang-sheet/products
//
// The catalogue the storefront needs to render its product page: roll width,
// the legal discrete heights, DPI choices, and the price of each size. Every
// figure is read from lib/presets.ts or produced by calculatePrice() — this
// route holds no pricing logic of its own.

export const OPTIONS = preflight;

export const GET = handle(async (req: Request) => {
  rateLimit(req, "read");

  const sizes = SHEET_HEIGHTS.map((heightIn) => {
    const price = calculatePrice(SHEET_WIDTH_IN, heightIn, 1);
    return {
      id: `gang-sheet-${SHEET_WIDTH_IN}x${heightIn}`,
      widthIn: SHEET_WIDTH_IN,
      heightIn,
      label: `${SHEET_WIDTH_IN}" × ${heightIn}"`,
      areaSqIn: SHEET_WIDTH_IN * heightIn,
      unitPrice: price.unitPrice,
      unitPriceCents: Math.round(price.unitPrice * 100),
    };
  });

  return ok(
    {
      product: {
        id: "dtf-gang-sheet",
        name: "DTF Gang Sheet",
        description:
          "Direct-to-film gang sheet printed on a 22.5 inch roll. Height is chosen in 12 inch steps.",
        currency: "USD",
        // Width is fixed by the roll; only height varies.
        widthIn: SHEET_WIDTH_IN,
        minHeightIn: SHEET_HEIGHTS[0],
        maxHeightIn: SHEET_HEIGHTS[SHEET_HEIGHTS.length - 1],
        heightStepIn: 12,
      },
      sizes,
      // Output resolutions the builder's SheetConfig accepts.
      dpiOptions: [150, 300],
      // Resolutions the export step can rasterise at.
      exportDpiOptions: [150, 300, 600],
      formats: ["png", "pdf"],
      quantityTiers: QUANTITY_TIERS.map((t) => ({
        minQty: t.minQty,
        discount: t.discount,
        label: `${Math.round(t.discount * 100)}% off ${t.minQty}+ copies`,
      })),
      printGuides: { bleedIn: BLEED_IN, safeZoneIn: SAFE_ZONE_IN },
    },
    200,
    corsHeaders(req)
  );
});
