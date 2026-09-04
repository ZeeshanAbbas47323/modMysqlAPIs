import { corsHeaders, preflight } from "@/lib/server/api/cors";
import { ApiError, handle, ok } from "@/lib/server/api/errors";
import { presentSession, revisionHeader } from "@/lib/server/api/present";
import { rateLimit } from "@/lib/server/api/rateLimit";
import { requireSession, saveState } from "@/lib/server/api/sessionStore";
import * as v from "@/lib/server/api/validate";
import { presignGet } from "@/lib/server/storage";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: { id: string } };

export const OPTIONS = preflight;

// GET the session's uploaded designs, each with a fresh presigned URL.
export const GET = handle<Ctx>(async (req, { params }) => {
  rateLimit(req, "read", params.id);
  const session = await requireSession(req, params.id);
  const presented = await presentSession(session, { withAssetUrls: true });

  return ok({ assets: presented.assets }, 200, {
    ...corsHeaders(req),
    ...revisionHeader(session),
  });
});

// POST /api/v1/gang-sheet/sessions/{id}/assets
//
// Step 2 of the upload: register a file the browser has already PUT to S3 using
// the URL from .../assets/presign. Keyed by the client-supplied asset id, so
// re-posting the same id updates that asset rather than duplicating it — which
// is what makes crop / background-removal / upscale edits idempotent.
export const POST = handle<Ctx>(async (req, { params }) => {
  rateLimit(req, "mutate", params.id);
  const session = await requireSession(req, params.id);
  const body = await v.jsonBody(req);

  const asset = v.sessionAsset(body, "asset");

  // The key must sit under this session's own prefix — otherwise a caller could
  // register (and then read back) an object belonging to someone else.
  const prefix = `gang-sheets/${session.id}/assets/`;
  if (!asset.s3Key.startsWith(prefix)) {
    throw new ApiError(
      "forbidden",
      "Storage key does not belong to this session."
    );
  }

  const existing = session.state.assets.findIndex((a) => a.id === asset.id);
  if (existing === -1 && session.state.assets.length >= v.LIMITS.maxAssets) {
    throw new ApiError(
      "unprocessable",
      `A session may hold at most ${v.LIMITS.maxAssets} designs.`
    );
  }

  const assets =
    existing === -1
      ? [...session.state.assets, asset]
      : session.state.assets.map((a) => (a.id === asset.id ? asset : a));

  const updated = await saveState(
    session,
    { ...session.state, assets },
    {
      expectedRevision:
        body.expectedRevision === undefined
          ? undefined
          : v.int(body.expectedRevision, "expectedRevision", 0, 1e9),
    }
  );

  return ok(
    {
      asset: {
        ...asset,
        url: await presignGet(asset.s3Key).catch(() => null),
      },
      revision: updated.revision,
    },
    existing === -1 ? 201 : 200,
    { ...corsHeaders(req), ...revisionHeader(updated) }
  );
});
