import { corsHeaders, preflight } from "@/lib/server/api/cors";
import { ApiError, handle, ok } from "@/lib/server/api/errors";
import { resolveProduct } from "@/lib/server/api/products";
import {
  enqueueRenderJob,
  getJobByOrderId,
  isRenderQueueConfigured,
} from "@/lib/server/api/renderJobs";
import { buildRenderPayload } from "@/lib/server/api/renderPayload";
import { rateLimit } from "@/lib/server/api/rateLimit";
import { requireSession } from "@/lib/server/api/sessionStore";
import { presignGet } from "@/lib/server/storage";
import * as v from "@/lib/server/api/validate";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: { id: string } };

export const OPTIONS = preflight;

function assertConfigured(): void {
  if (!isRenderQueueConfigured()) {
    throw new ApiError(
      "not_configured",
      "Server-side rendering is not configured on this server (RENDER_WORKER_SECRET)."
    );
  }
}

// POST /api/v1/gang-sheet/sessions/{id}/render
//
// Queue the sheets for rasterising on the render server.
//
// This exists so the print file never travels on the shopper's connection. A
// finished sheet runs to tens of megabytes; uploading one from a browser took
// minutes, and the shopper had to sit and watch it. Here the browser sends a
// few kilobytes of instructions and the render server writes the file straight
// to storage.
//
// Body:
//   orderId   the order these files belong to — also the storage prefix
//   dpi       default: the product's own
//   formats   ["png"] by default; PDF is not rendered server-side yet
//   name, includeBackground, cropMarks, includeBleed
//
// Idempotent on orderId: pressing the button twice, or retrying a request that
// timed out, returns the job already running rather than rendering twice.
export const POST = handle<Ctx>(async (req, { params }) => {
  rateLimit(req, "compute", params.id);
  assertConfigured();
  const session = await requireSession(req, params.id);
  const body = await v.jsonBody(req);

  if (session.state.sheets.length === 0) {
    throw new ApiError("unprocessable", "This session has no sheets to render.");
  }

  const formats = body.formats === undefined
    ? (["png"] as const satisfies readonly ("png" | "pdf")[])
    : v.asArray(body.formats, "formats").map((f, i) =>
        v.oneOf(f, `formats[${i}]`, ["png", "pdf"] as const)
      );

  const product = await resolveProduct(session.productId);
  const payload = buildRenderPayload(session, product, {
    orderId: v.id(body.orderId, "orderId"),
    dpi: body.dpi === undefined ? undefined : v.int(body.dpi, "dpi", 72, 1200),
    formats: [...formats],
    includeBackground: v.bool(body.includeBackground, "includeBackground", false),
    cropMarks: v.bool(body.cropMarks, "cropMarks", false),
    includeBleed: v.bool(body.includeBleed, "includeBleed", false),
    name: v.optStr(body.name, "name", v.LIMITS.maxNameLength),
  });

  const job = await enqueueRenderJob({
    payload,
    sessionId: session.id,
    userId: session.userId,
  });

  return ok({ job }, 202, corsHeaders(req));
});

// GET /api/v1/gang-sheet/sessions/{id}/render?orderId=...
//
// Poll a queued render. Once it is done the response carries a short-lived
// download URL per file; until then it carries the stage the worker is on, so
// the shopper sees something other than a spinner.
export const GET = handle<Ctx>(async (req, { params }) => {
  rateLimit(req, "read", params.id);
  assertConfigured();
  await requireSession(req, params.id);

  const orderId = new URL(req.url).searchParams.get("orderId");
  if (!orderId) {
    throw new ApiError("bad_request", "orderId is required.");
  }

  const job = await getJobByOrderId(orderId);
  if (!job) throw new ApiError("not_found", "No render has been queued for that order.");

  const files =
    job.status === "done" && job.artifacts
      ? await Promise.all(
          job.artifacts.map(async (a) => ({
            name: a.name,
            format: a.format,
            sizeBytes: a.sizeBytes,
            s3Key: a.s3Key,
            url: await presignGet(a.s3Key).catch(() => null),
          }))
        )
      : [];

  return ok({ job, files }, 200, corsHeaders(req));
});
