import { handle, ok } from "@/lib/server/api/errors";
import {
  createProduct,
  presentForAdmin,
  pricePreview,
  productInput,
  replaceSizes,
  replaceTiers,
  requireAdmin,
  sizeInputs,
  tierInputs,
} from "@/lib/server/api/adminProducts";
import { getProductById, listAllProducts } from "@/lib/server/api/products";
import * as v from "@/lib/server/api/validate";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// Admin product management. Every route here requires the gs_session cookie of
// an account with the admin role (or an email in ADMIN_EMAILS).
//
// No CORS: this is same-origin only, driven by the /admin page. Deliberately
// not reachable cross-origin, and never with a store API key.

// GET /api/v1/admin/products — every product, active and inactive.
export const GET = handle(async () => {
  await requireAdmin();
  const products = await listAllProducts();
  return ok({
    products: products.map((p) => ({
      ...presentForAdmin(p),
      pricePreview: pricePreview(p),
    })),
  });
});

// POST /api/v1/admin/products — create a product, optionally with its sizes
// and tiers in the same call (which is what the admin form does).
export const POST = handle(async (req: Request) => {
  await requireAdmin();
  const body = await v.jsonBody(req);

  const id = await createProduct(productInput(body));

  if (body.sizes !== undefined) await replaceSizes(id, sizeInputs(body.sizes));
  if (body.tiers !== undefined) await replaceTiers(id, tierInputs(body.tiers));

  const product = await getProductById(id);
  return ok({ product: presentForAdmin(product) }, 201);
});
