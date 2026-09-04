import { corsHeaders, preflight } from "@/lib/server/api/cors";
import { ApiError, handle, ok } from "@/lib/server/api/errors";
import { revisionHeader } from "@/lib/server/api/present";
import { rateLimit } from "@/lib/server/api/rateLimit";
import { requireSession, saveState } from "@/lib/server/api/sessionStore";
import * as v from "@/lib/server/api/validate";
import { deleteObject, presignGet } from "@/lib/server/storage";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: { id: string; assetId: string } };

export const OPTIONS = preflight;

// GET one asset with a fresh presigned URL.
export const GET = handle<Ctx>(async (req, { params }) => {
  rateLimit(req, "read", params.id);
  const session = await requireSession(req, params.id);
  const asset = session.state.assets.find((a) => a.id === params.assetId);
  if (!asset) throw new ApiError("not_found", "Asset not found.");

  return ok(
    { asset: { ...asset, url: await presignGet(asset.s3Key).catch(() => null) } },
    200,
    { ...corsHeaders(req), ...revisionHeader(session) }
  );
});

// PATCH — rename an asset (metadata only; bytes are replaced by re-uploading).
export const PATCH = handle<Ctx>(async (req, { params }) => {
  rateLimit(req, "mutate", params.id);
  const session = await requireSession(req, params.id);
  const asset = session.state.assets.find((a) => a.id === params.assetId);
  if (!asset) throw new ApiError("not_found", "Asset not found.");

  const body = await v.jsonBody(req);
  const name = v.optStr(body.name, "name", v.LIMITS.maxNameLength);
  if (name === undefined) return ok({ asset }, 200, corsHeaders(req));

  const next = { ...asset, name: name.trim() || asset.name };
  const updated = await saveState(session, {
    ...session.state,
    assets: session.state.assets.map((a) => (a.id === next.id ? next : a)),
  });

  return ok({ asset: next, revision: updated.revision }, 200, {
    ...corsHeaders(req),
    ...revisionHeader(updated),
  });
});

// DELETE an asset and every element that placed it.
//
// Mirrors the store's removeAsset(): dropping a design also drops its
// placements, so no element is ever left pointing at a missing image.
// Idempotent — deleting an absent asset returns 200.
export const DELETE = handle<Ctx>(async (req, { params }) => {
  rateLimit(req, "mutate", params.id);
  const session = await requireSession(req, params.id);
  const asset = session.state.assets.find((a) => a.id === params.assetId);

  if (!asset) {
    return ok({ ok: true, revision: session.revision }, 200, {
      ...corsHeaders(req),
      ...revisionHeader(session),
    });
  }

  const updated = await saveState(session, {
    assets: session.state.assets.filter((a) => a.id !== asset.id),
    sheets: session.state.sheets.map((sh) => ({
      ...sh,
      elements: sh.elements.filter(
        (e) => !(e.type === "image" && e.assetId === asset.id)
      ),
    })),
  });

  // Best-effort byte cleanup. A failure here leaves an orphaned object, which
  // costs storage but breaks nothing — so it must not fail the request.
  try {
    await deleteObject(asset.s3Key);
  } catch (err) {
    console.error("[api/v1] failed to delete asset object:", asset.s3Key, err);
  }

  return ok({ ok: true, revision: updated.revision }, 200, {
    ...corsHeaders(req),
    ...revisionHeader(updated),
  });
});
