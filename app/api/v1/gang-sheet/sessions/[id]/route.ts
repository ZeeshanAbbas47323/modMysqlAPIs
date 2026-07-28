import { corsHeaders, preflight } from "@/lib/server/api/cors";
import { handle, ok } from "@/lib/server/api/errors";
import { presentSession, revisionHeader } from "@/lib/server/api/present";
import { rateLimit } from "@/lib/server/api/rateLimit";
import {
  abandonSession,
  requireSession,
  saveState,
  type SessionState,
} from "@/lib/server/api/sessionStore";
import * as v from "@/lib/server/api/validate";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: { id: string } };

export const OPTIONS = preflight;

// GET /api/v1/gang-sheet/sessions/{id}
//
// The full current state: sheets, assets (with presigned URLs), and — when
// ?derived=1 — stats, pricing and validation computed by the builder's own
// modules. Safe to poll; always no-store.
export const GET = handle<Ctx>(async (req, { params }) => {
  rateLimit(req, "read", params.id);
  const session = await requireSession(req, params.id);

  const derived = new URL(req.url).searchParams.get("derived") === "1";

  return ok(
    { session: await presentSession(session, { withDerived: derived }) },
    200,
    { ...corsHeaders(req), ...revisionHeader(session) }
  );
});

// PATCH /api/v1/gang-sheet/sessions/{id}
//
// Replace the whole state and/or the session metadata. This is what the
// builder's autosave calls — it already holds the authoritative state, so a
// wholesale replace is both simpler and cheaper than diffing.
//
// Body:
//   sheets            full sheets array (optional)
//   assets            full assets array (optional)
//   quantity          copies of the finished gang sheet (optional)
//   name              sheet name (optional)
//   expectedRevision  reject with 409 if the stored revision has moved on
//
// Idempotent given a fixed `expectedRevision`: replaying the same request
// returns 409 rather than applying twice.
export const PATCH = handle<Ctx>(async (req, { params }) => {
  rateLimit(req, "mutate", params.id);
  const session = await requireSession(req, params.id);
  const body = await v.jsonBody(req);

  const next: SessionState = {
    sheets:
      body.sheets === undefined
        ? session.state.sheets
        : v.sheets(body.sheets, "sheets"),
    assets:
      body.assets === undefined
        ? session.state.assets
        : v.sessionAssets(body.assets, "assets"),
  };

  const updated = await saveState(session, next, {
    expectedRevision:
      body.expectedRevision === undefined
        ? undefined
        : v.int(body.expectedRevision, "expectedRevision", 0, 1e9),
    quantity:
      body.quantity === undefined
        ? undefined
        : v.int(body.quantity, "quantity", 1, v.LIMITS.maxQuantity),
    name:
      body.name === undefined
        ? undefined
        : v.str(body.name, "name", v.LIMITS.maxNameLength),
  });

  return ok({ session: await presentSession(updated) }, 200, {
    ...corsHeaders(req),
    ...revisionHeader(updated),
  });
});

// DELETE /api/v1/gang-sheet/sessions/{id}
//
// Abandon the session. Soft delete: the row is kept (status = 'abandoned') so a
// finalized cart item never loses its parent, and the pruning job clears
// expired drafts later. Idempotent — deleting twice still returns 200.
export const DELETE = handle<Ctx>(async (req, { params }) => {
  rateLimit(req, "mutate", params.id);
  const session = await requireSession(req, params.id);

  if (session.status === "draft") await abandonSession(session.id);

  return ok({ ok: true, status: "abandoned" }, 200, corsHeaders(req));
});
