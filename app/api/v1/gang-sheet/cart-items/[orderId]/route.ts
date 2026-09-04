import { eq } from "drizzle-orm";
import { corsHeaders, preflight } from "@/lib/server/api/cors";
import { ApiError, handle, ok } from "@/lib/server/api/errors";
import { assertStoreApiKey } from "@/lib/server/api/handoff";
import { rateLimit } from "@/lib/server/api/rateLimit";
import * as v from "@/lib/server/api/validate";
import { getDb } from "@/lib/server/db";
import { gangSheetCartItems } from "@/lib/server/schema";
import { presignGet } from "@/lib/server/storage";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: { orderId: string } };

export const OPTIONS = preflight;

// GET /api/v1/gang-sheet/cart-items/{orderId}
//
// Server-to-server: modfirst.com reads back the authoritative record for a cart
// line — at checkout, when building the order, or to fetch fresh download links
// for production.
//
// Auth: `Authorization: Bearer <STORE_API_KEY>`. This is deliberately NOT
// reachable with a session token: it returns the price the shop will charge, so
// it must never be callable from a shopper's browser.
export const GET = handle<Ctx>(async (req, { params }) => {
  rateLimit(req, "read", "cart-items");
  assertStoreApiKey(req);

  const orderId = v.str(params.orderId, "orderId", 64);
  const rows = await getDb()
    .select()
    .from(gangSheetCartItems)
    .where(eq(gangSheetCartItems.orderId, orderId))
    .limit(1);

  const row = rows[0];
  if (!row) throw new ApiError("not_found", "Cart item not found.");

  const artifacts = (row.artifacts as { name: string; s3Key: string; format: string; sizeBytes: number }[]) ?? [];
  const includeSnapshot = new URL(req.url).searchParams.get("snapshot") === "1";

  return ok(
    {
      cartItem: {
        orderId: row.orderId,
        sessionId: row.sessionId,
        status: row.status,
        /**
         * How many times the shopper has revised this order. 1 = never edited.
         * Re-read the price whenever this changes: an edit can move it.
         */
        revision: row.revision,
        name: row.name,
        quantity: row.quantity,
        currency: row.currency,
        unitPriceCents: row.unitPriceCents,
        totalPriceCents: row.totalPriceCents,
        priceBreakdown: row.priceBreakdown,
        metrics: row.metrics,
        externalCustomerId: row.externalCustomerId,
        externalCartId: row.externalCartId,
        createdAt: new Date(row.createdAt).toISOString(),
        artifacts: await Promise.all(
          artifacts.map(async (a) => ({
            name: a.name,
            format: a.format,
            sizeBytes: a.sizeBytes,
            s3Key: a.s3Key,
            url: await presignGet(a.s3Key).catch(() => null),
          }))
        ),
        // The full builder state, for reprints and support. Large — opt in.
        ...(includeSnapshot ? { snapshot: row.snapshot } : {}),
      },
    },
    200,
    corsHeaders(req)
  );
});

// PATCH /api/v1/gang-sheet/cart-items/{orderId}
//
// The storefront reports back what happened to the line item: `added` once it
// is in the cart, `failed` if the cart rejected it. Purely informational — it
// gives support a way to spot orders that were built but never made it into a
// cart. Idempotent.
export const PATCH = handle<Ctx>(async (req, { params }) => {
  rateLimit(req, "mutate", "cart-items");
  assertStoreApiKey(req);

  const body = await v.jsonBody(req);
  const status = v.oneOf(body.status, "status", ["pending", "added", "failed"] as const);
  const orderId = v.str(params.orderId, "orderId", 64);

  const rows = await getDb()
    .select({ id: gangSheetCartItems.id })
    .from(gangSheetCartItems)
    .where(eq(gangSheetCartItems.orderId, orderId))
    .limit(1);
  if (!rows[0]) throw new ApiError("not_found", "Cart item not found.");

  await getDb()
    .update(gangSheetCartItems)
    .set({
      status,
      ...(body.externalCartId !== undefined
        ? { externalCartId: v.str(body.externalCartId, "externalCartId", 191) }
        : {}),
    })
    .where(eq(gangSheetCartItems.orderId, orderId));

  return ok({ ok: true, orderId, status }, 200, corsHeaders(req));
});
