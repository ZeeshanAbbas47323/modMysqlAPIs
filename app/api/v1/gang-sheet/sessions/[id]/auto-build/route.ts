import { corsHeaders, preflight } from "@/lib/server/api/cors";
import { ApiError, handle, ok } from "@/lib/server/api/errors";
import {
  computeAutoBuild,
  computeSessionPricing,
  computeStats,
  type AutoBuildSpec,
} from "@/lib/server/api/calc";
import { revisionHeader } from "@/lib/server/api/present";
import { rateLimit } from "@/lib/server/api/rateLimit";
import { allowedHeights, resolveProduct } from "@/lib/server/api/products";
import { assertMutable, requireSession, saveState } from "@/lib/server/api/sessionStore";
import * as v from "@/lib/server/api/validate";
import { formatMoney } from "@/lib/presets";
import type { Dpi } from "@/lib/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: { id: string } };

export const OPTIONS = preflight;

/** Largest print either dimension may be asked for, as a sanity bound. */
const MAX_SIDE_IN = 300;
const MAX_QUANTITY = 2000;

// POST /api/v1/gang-sheet/sessions/{id}/auto-build
//
// "Transfers by size": the shopper uploads artwork and says how big each copy
// prints and how many they want — the sheet itself is worked out here.
//
// Upload the artwork first with the existing two steps (assets/presign, then
// assets), then name those assets here. The bytes never pass through this
// route; it only arranges what is already in storage.
//
// Body:
//   items    [{ assetId, widthIn, heightIn, quantity }] — at least one
//   replace  discard the session's current sheets first (default true)
//   options  NestOptions overrides (spacing, margin, rotation, …)
//
// The layout comes from the same packer the builder's Auto Build button uses:
// each sheet is packed at the product's tallest allowed size before another is
// opened, then shrunk to the smallest legal height that still holds it. So the
// API and the UI cannot disagree about how a given order lays out.
//
// Returns the sheets that were created, what would not fit, and the catalogue
// price for the result.
export const POST = handle<Ctx>(async (req, { params }) => {
  rateLimit(req, "compute", params.id);
  const session = await requireSession(req, params.id);
  assertMutable(session);

  const body = await v.jsonBody(req);
  const rawItems = v.asArray(body.items, "items");
  if (rawItems.length === 0) {
    throw new ApiError("bad_request", "items must contain at least one entry.");
  }

  const known = new Set(session.state.assets.map((a) => a.id));
  const specs: AutoBuildSpec[] = rawItems.map((raw, i) => {
    const item = v.asObject(raw, `items[${i}]`);
    const assetId = v.id(item.assetId, `items[${i}].assetId`);
    if (!known.has(assetId)) {
      // Upload and register the asset first; arranging artwork the session has
      // never seen would produce a sheet that cannot be rendered.
      throw new ApiError(
        "bad_request",
        `items[${i}].assetId "${assetId}" is not an asset of this session. Upload it first.`
      );
    }
    return {
      assetId,
      widthIn: v.num(item.widthIn, `items[${i}].widthIn`, 0.25, MAX_SIDE_IN),
      heightIn: v.num(item.heightIn, `items[${i}].heightIn`, 0.25, MAX_SIDE_IN),
      quantity: Math.round(v.num(item.quantity, `items[${i}].quantity`, 1, MAX_QUANTITY)),
    };
  });

  const replace = v.bool(body.replace, "replace", true);
  const product = await resolveProduct(session.productId);
  const heights = allowedHeights(product);
  if (heights.length === 0) {
    // Without a ladder there is no height to pack to, and the packer would
    // report every item as too large — which points at the artwork rather than
    // at the product that is actually missing its sizes.
    throw new ApiError(
      "not_configured",
      `Product "${product.slug}" has no sheet sizes yet. Add at least one size in the admin catalogue before building.`
    );
  }

  const built = await computeAutoBuild(specs, {
    sheetWidth: product.widthIn,
    heights,
    dpi: product.dpi as Dpi,
    assets: session.state.assets,
    options: body.options === undefined ? undefined : v.asObject(body.options, "options"),
  });

  if (built.sheets.length === 0) {
    throw new ApiError(
      "unprocessable",
      "Nothing could be placed — every item is larger than the sheet.",
      { unplaceable: built.unplaceable }
    );
  }

  // Keeping the existing sheets means the new ones are appended; the packer
  // only sees the new items either way, so sheets already in the session are
  // left exactly as they are.
  const sheets = replace ? built.sheets : [...session.state.sheets, ...built.sheets];
  const updated = await saveState(session, { ...session.state, sheets });

  const pricing = await computeSessionPricing(
    updated.state,
    updated.quantity,
    updated.productId
  );

  return ok(
    {
      revision: updated.revision,
      sheets: updated.state.sheets.map((sh) => ({
        id: sh.id,
        name: sh.name,
        widthIn: sh.config.widthIn,
        heightIn: sh.config.heightIn,
        elementCount: sh.elements.length,
      })),
      placed: built.stats.placed,
      requested: built.stats.requested,
      /** Copies that did not fit even on a full-height sheet. */
      unplaceable: built.unplaceable,
      pricing: {
        ...pricing,
        formatted: {
          unitPrice: formatMoney(pricing.unitPrice),
          discountedUnitPrice: formatMoney(pricing.discountedUnitPrice),
          total: formatMoney(pricing.total),
        },
      },
      stats: computeStats(updated.state),
    },
    200,
    { ...corsHeaders(req), ...revisionHeader(updated) }
  );
});
