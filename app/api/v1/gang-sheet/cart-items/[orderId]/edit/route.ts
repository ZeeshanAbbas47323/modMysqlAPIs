import { publicOrigin } from "@/lib/server/api/origin";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { eq } from "drizzle-orm";
import { corsHeaders, preflight } from "@/lib/server/api/cors";
import { ApiError, handle, ok } from "@/lib/server/api/errors";
import { rateLimit } from "@/lib/server/api/rateLimit";
import * as v from "@/lib/server/api/validate";
import { getDb } from "@/lib/server/db";
import { gangSheetCartItems, gangSheetSessions } from "@/lib/server/schema";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: { orderId: string } };

// Re-open a placed order for editing.
//
// The shopper follows `editUrl` from the cart, lands back in the builder with
// their sheet exactly as they left it, changes something, and clicks Add to
// Cart again. That second finalize UPDATES the same order rather than creating
// a new one — so the storefront's cart line, and its orderId, stay valid.
//
// Auth is the edit token embedded in `editUrl`. It is stored hashed, exactly
// like the session token, and is the only credential that can reopen an order.

const SESSION_TTL_MS = 14 * 24 * 60 * 60 * 1000;

const hash = (s: string) => createHash("sha256").update(s).digest("hex");

export const OPTIONS = preflight;

// POST /api/v1/gang-sheet/cart-items/{orderId}/edit
//
// Body: { editToken }
// Returns: { sessionId, token, builderUrl } — the same shape as creating a
// session, so the storefront can mount the iframe with no special-casing.
//
// Idempotent: re-opening an already-reopened order returns a fresh session
// token for the same session rather than erroring, so a shopper who clicks
// "Edit" twice does not get stuck.
export const POST = handle<Ctx>(async (req, { params }) => {
  rateLimit(req, "mutate", "edit");

  const orderId = v.str(params.orderId, "orderId", 64);
  const body = await v.jsonBody(req);
  const editToken = v.str(body.editToken, "editToken", 256);

  const rows = await getDb()
    .select()
    .from(gangSheetCartItems)
    .where(eq(gangSheetCartItems.orderId, orderId))
    .limit(1);

  const item = rows[0];
  // Unknown order and wrong token are the same answer — an attacker must not
  // be able to learn which order ids exist.
  if (!item || !item.editTokenHash) {
    throw new ApiError("not_found", "That order cannot be edited.");
  }

  const presented = Buffer.from(hash(editToken), "utf8");
  const stored = Buffer.from(item.editTokenHash, "utf8");
  if (presented.length !== stored.length || !timingSafeEqual(presented, stored)) {
    throw new ApiError("not_found", "That order cannot be edited.");
  }

  const sessionRows = await getDb()
    .select()
    .from(gangSheetSessions)
    .where(eq(gangSheetSessions.id, item.sessionId))
    .limit(1);

  const session = sessionRows[0];
  if (!session) {
    // The session was pruned but the order survived. The artwork state lives on
    // in the order's snapshot, so this is recoverable — but not silently, since
    // re-creating it would need a new session id and break the link.
    throw new ApiError(
      "gone",
      "The design for this order is no longer available for editing. Please start a new gang sheet."
    );
  }

  // A fresh session token: the original was handed to the browser weeks ago and
  // may well have leaked into history or a bookmark.
  const token = randomBytes(32).toString("base64url");

  await getDb()
    .update(gangSheetSessions)
    .set({
      tokenHash: hash(token),
      // `reopened` rather than `draft`: finalize uses it to tell an edit from a
      // first-time checkout, and support can see the order was revised.
      status: "reopened",
      expiresAt: new Date(Date.now() + SESSION_TTL_MS),
    })
    .where(eq(gangSheetSessions.id, session.id));

  const origin = publicOrigin(req);
  const builderUrl =
    `${origin}/builder?session=${session.id}` +
    `&token=${encodeURIComponent(token)}` +
    `&order=${encodeURIComponent(orderId)}`;

  return ok(
    {
      sessionId: session.id,
      token,
      builderUrl,
      orderId,
      revision: item.revision,
      /** The builder shows "Update order" instead of "Add to cart" for this. */
      editing: true,
    },
    200,
    corsHeaders(req)
  );
});
