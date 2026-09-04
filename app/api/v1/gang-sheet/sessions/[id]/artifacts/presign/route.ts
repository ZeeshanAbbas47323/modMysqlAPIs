import { corsHeaders, preflight } from "@/lib/server/api/cors";
import { ApiError, handle, ok } from "@/lib/server/api/errors";
import { rateLimit } from "@/lib/server/api/rateLimit";
import { assertMutable, requireSession } from "@/lib/server/api/sessionStore";
import * as v from "@/lib/server/api/validate";
import { isStorageConfigured, presignPut } from "@/lib/server/storage";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: { id: string } };

const CONTENT_TYPES: Record<string, string> = {
  png: "image/png",
  pdf: "application/pdf",
};

export const OPTIONS = preflight;

// POST /api/v1/gang-sheet/sessions/{id}/artifacts/presign
//
// Presigned PUT URLs for the finished production files.
//
// Rasterisation stays in the browser: lib/export/{render,png,pdf}.ts need a
// canvas, and they are the existing, proven renderer. So the flow is —
//   1. the builder renders exactly as it does today,
//   2. it PUTs each blob to a signed URL from here,
//   3. it calls /finalize with the resulting keys.
//
// Body: { orderId, files: [{ name, format }] }
// Returns one presigned URL per file, all under the same immutable prefix.
export const POST = handle<Ctx>(async (req, { params }) => {
  rateLimit(req, "finalize", params.id);
  const session = await requireSession(req, params.id);
  assertMutable(session);

  if (!isStorageConfigured()) {
    throw new ApiError(
      "not_configured",
      "File storage is not configured on this server (BUNNY_STORAGE_ZONE / BUNNY_STORAGE_ACCESS_KEY)."
    );
  }

  const body = await v.jsonBody(req);

  // The order id is minted client-side (lib/orderId.ts) so the same value names
  // the S3 folder and the cart line item. Format is enforced, not trusted.
  const orderId = v.str(body.orderId, "orderId", 64);
  if (!/^GS-\d{8}-[0-9A-HJKMNP-TV-Z]{4}$/.test(orderId)) {
    throw new ApiError(
      "bad_request",
      "`orderId` must look like GS-YYYYMMDD-XXXX."
    );
  }

  const files = v.asArray(body.files, "files");
  if (files.length === 0) throw new ApiError("bad_request", "`files` must not be empty.");
  if (files.length > v.LIMITS.maxArtifacts) {
    throw new ApiError(
      "payload_too_large",
      `At most ${v.LIMITS.maxArtifacts} files per order.`
    );
  }

  const prefix = `gang-sheets/${session.id}/orders/${orderId}`;

  const uploads = await Promise.all(
    files.map(async (raw, i) => {
      const f = v.asObject(raw, `files[${i}]`);
      const format = v.oneOf(f.format, `files[${i}].format`, ["png", "pdf"] as const);
      // Strip any path component — the key must stay inside the prefix.
      const name = v
        .str(f.name, `files[${i}].name`, 200)
        .replace(/[/\\]/g, "_")
        .replace(/^\.+/, "");
      if (!name) throw new ApiError("bad_request", `\`files[${i}].name\` is empty.`);

      const s3Key = `${prefix}/${name}`;
      return {
        name,
        format,
        s3Key,
        contentType: CONTENT_TYPES[format],
        url: await presignPut(s3Key, CONTENT_TYPES[format]),
        requiredHeaders: { "Content-Type": CONTENT_TYPES[format] },
      };
    })
  );

  return ok(
    { orderId, prefix, uploads, expiresIn: Number(process.env.STORAGE_URL_TTL ?? 900) },
    200,
    corsHeaders(req)
  );
});
