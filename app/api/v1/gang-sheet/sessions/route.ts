import { publicOrigin } from "@/lib/server/api/origin";
import { corsHeaders, preflight } from "@/lib/server/api/cors";
import { handle, ok } from "@/lib/server/api/errors";
import { findProduct } from "@/lib/server/api/products";
import { resolveRequestedSize } from "@/lib/server/api/sessionSize";
import { presentSession, revisionHeader } from "@/lib/server/api/present";
import { rateLimit } from "@/lib/server/api/rateLimit";
import {
  createSession,
  pruneExpired,
  type SessionState,
} from "@/lib/server/api/sessionStore";
import * as v from "@/lib/server/api/validate";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// POST /api/v1/gang-sheet/sessions
//
// Opens a gang-sheet session. This is the first call the website makes when a
// shopper clicks "Build": it mints a session, returns a bearer token, and hands
// back the URL to load in the iframe.
//
// Body (all optional):
//   handoffToken  signed token from modfirst.com identifying the customer
//   name          initial sheet name
//   quantity      copies of the finished gang sheet (default 1)
//   widthIn       roll width the storefront quoted — checked, never applied
//   heightIn      sheet length the shopper chose and is paying for
//   state         { sheets, assets } to resume from — omit for a blank sheet
//
// The size fields are advisory and never fail the call: anything missing or
// out of range falls back to the product's own default, and `size` in the
// response says which dimensions the session actually opened on, with a note
// whenever that differs from what was asked for. Silently opening a 24" sheet
// for a shopper who paid for 60" was the whole problem.
//
// Not idempotent by design: each call opens a distinct build. Callers that want
// to resume should store the returned id + token and GET the session instead.

export const OPTIONS = preflight;

export const POST = handle(async (req: Request) => {
  rateLimit(req, "createSession");

  const body = await v.jsonBody(req);

  let state: SessionState | undefined;
  if (body.state !== undefined) {
    const s = v.asObject(body.state, "state");
    state = {
      sheets: v.sheets(s.sheets, "state.sheets"),
      assets: v.sessionAssets(s.assets, "state.assets"),
    };
  }

  // `productId` accepts either the product's slug or its id — the storefront
  // usually has the slug on hand. Omit it and the session opens on the default
  // product, which keeps every existing integration working unchanged.
  const productRef = v.optStr(body.productId ?? body.product, "productId", 120);
  const product = productRef ? await findProduct(productRef) : undefined;

  const size = resolveRequestedSize(body, product, state !== undefined);

  const { session, token, claims } = await createSession({
    product,
    heightIn: size.requestedHeightIn,
    handoffToken: v.optStr(body.handoffToken, "handoffToken", 4096),
    origin: req.headers.get("origin") ?? undefined,
    name: v.optStr(body.name, "name", v.LIMITS.maxNameLength),
    quantity:
      body.quantity === undefined
        ? 1
        : v.int(body.quantity, "quantity", 1, v.LIMITS.maxQuantity),
    // Only pass a state when the caller actually supplied one. Passing
    // `emptyState()` here would build the blank sheet WITHOUT the product and
    // then win over createSession's own product-aware default — which is how a
    // 43" session ended up on a 22.5" sheet.
    state,
  });

  // Opportunistic housekeeping; never blocks the response.
  void pruneExpired();

  const origin = publicOrigin(req);
  const builderUrl = `${origin}/builder?session=${session.id}&token=${encodeURIComponent(token)}`;

  return ok(
    {
      session: await presentSession(session),
      // The bearer token is shown exactly once — store it client-side.
      token,
      builderUrl,
      // What the caller asked for versus what the session opened on, so a
      // mismatch is visible rather than discovered on the printed sheet.
      size: {
        requested: size.requested,
        applied: {
          widthIn: session.state.sheets[0]?.config.widthIn ?? null,
          heightIn: session.state.sheets[0]?.config.heightIn ?? null,
        },
        notices: size.notices,
      },
      // Echoed so the storefront can correlate its own records.
      reference: claims?.reference ?? null,
      expiresAt: new Date(session.expiresAt).toISOString(),
    },
    201,
    { ...corsHeaders(req), ...revisionHeader(session) }
  );
});
