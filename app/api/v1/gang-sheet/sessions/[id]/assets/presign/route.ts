import { corsHeaders, preflight } from "@/lib/server/api/cors";
import { ApiError, handle, ok } from "@/lib/server/api/errors";
import { rateLimit } from "@/lib/server/api/rateLimit";
import { assertMutable, requireSession } from "@/lib/server/api/sessionStore";
import * as v from "@/lib/server/api/validate";
import { isStorageConfigured, presignPut } from "@/lib/server/storage";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: { id: string } };

// Image types the builder can place. Matches what the upload path already
// accepts client-side; anything else is rejected before a URL is issued.
const ALLOWED_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "image/svg+xml",
  "image/avif",
]);

export const OPTIONS = preflight;

// POST /api/v1/gang-sheet/sessions/{id}/assets/presign
//
// Step 1 of the upload. Returns a short-TTL signed PUT URL. Since the move to
// Bunny (no presigned uploads) that URL is /api/storage on this server, which
// streams the body through to the storage zone.
//
// Body: { assetId, contentType, sizeBytes? }
// Returns: { assetId, s3Key, url, expiresIn }
//
// Idempotent: presigning the same assetId twice yields the same key, so a
// retried upload overwrites rather than orphaning the first attempt.
export const POST = handle<Ctx>(async (req, { params }) => {
  rateLimit(req, "mutate", params.id);
  const session = await requireSession(req, params.id);
  assertMutable(session);

  if (!isStorageConfigured()) {
    throw new ApiError(
      "not_configured",
      "File storage is not configured on this server (BUNNY_STORAGE_ZONE / BUNNY_STORAGE_ACCESS_KEY)."
    );
  }

  const body = await v.jsonBody(req);
  const assetId = v.id(body.assetId, "assetId");
  const contentType = v.str(body.contentType ?? "image/png", "contentType", 100);

  if (!ALLOWED_TYPES.has(contentType)) {
    throw new ApiError(
      "unprocessable",
      `Unsupported image type "${contentType}".`,
      { allowed: [...ALLOWED_TYPES] }
    );
  }

  // Advisory only — S3 enforces nothing here, but rejecting early saves the
  // shopper a long upload that would fail at render time anyway.
  if (body.sizeBytes !== undefined) {
    v.int(body.sizeBytes, "sizeBytes", 0, 200 * 1024 * 1024);
  }

  const s3Key = `gang-sheets/${session.id}/assets/${assetId}`;
  const ttl = Number(process.env.STORAGE_URL_TTL ?? 900);

  return ok(
    {
      assetId,
      s3Key,
      url: await presignPut(s3Key, contentType),
      expiresIn: ttl,
      // Send this exact header on the PUT, or the signature check rejects it.
      requiredHeaders: { "Content-Type": contentType },
    },
    200,
    corsHeaders(req)
  );
});
