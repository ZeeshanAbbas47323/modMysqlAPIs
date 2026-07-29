import { handle, ok } from "@/lib/server/api/errors";
import {
  deleteProduct,
  presentForAdmin,
  pricePreview,
  productInput,
  replaceSizes,
  replaceTiers,
  requireAdmin,
  sizeInputs,
  tierInputs,
  updateProduct,
} from "@/lib/server/api/adminProducts";
import { getProductById } from "@/lib/server/api/products";
import * as v from "@/lib/server/api/validate";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: { id: string } };

// GET /api/v1/admin/products/{id}
export const GET = handle<Ctx>(async (_req, { params }) => {
  await requireAdmin();
  const product = await getProductById(params.id);
  return ok({
    product: presentForAdmin(product),
    pricePreview: pricePreview(product),
  });
});

// PATCH /api/v1/admin/products/{id}
//
// Updates the product, and replaces its sizes/tiers when those keys are
// present. Omitting `sizes` leaves the existing sizes alone; sending `sizes`
// replaces the whole list — that is what the admin table posts on save.
export const PATCH = handle<Ctx>(async (req, { params }) => {
  await requireAdmin();
  const body = await v.jsonBody(req);

  // Merge onto the current product so a partial patch stays valid: the admin
  // form may send only the fields it edits.
  const current = await getProductById(params.id);
  const merged = {
    slug: body.slug ?? current.slug,
    name: body.name ?? current.name,
    description: body.description !== undefined ? body.description : current.description,
    widthIn: body.widthIn ?? current.widthIn,
    dpi: body.dpi ?? current.dpi,
    pricePerSqIn: body.pricePerSqIn ?? current.pricePerSqIn,
    minPriceCents: body.minPriceCents ?? current.minPriceCents,
    bleedIn: body.bleedIn ?? current.bleedIn,
    safeZoneIn: body.safeZoneIn ?? current.safeZoneIn,
    active: body.active !== undefined ? body.active : current.active,
    sortOrder: body.sortOrder ?? 0,
  };

  await updateProduct(params.id, productInput(merged));

  if (body.sizes !== undefined) await replaceSizes(params.id, sizeInputs(body.sizes));
  if (body.tiers !== undefined) await replaceTiers(params.id, tierInputs(body.tiers));

  const product = await getProductById(params.id);
  return ok({
    product: presentForAdmin(product),
    pricePreview: pricePreview(product),
  });
});

// DELETE /api/v1/admin/products/{id}
//
// Sizes and tiers cascade. Existing sessions and orders keep their product_id
// and fall back to the original pricing, so deleting a product never rewrites
// an order that was already placed.
export const DELETE = handle<Ctx>(async (_req, { params }) => {
  await requireAdmin();
  await deleteProduct(params.id);
  return ok({ ok: true });
});
