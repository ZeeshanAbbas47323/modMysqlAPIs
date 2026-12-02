import { ApiError, handle, ok } from "@/lib/server/api/errors";
import * as v from "@/lib/server/api/validate";
import {
  assertRenderWorker,
  completeJob,
  type RenderArtifact,
} from "@/lib/server/api/renderJobs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: { id: string } };

// POST /api/internal/render-jobs/{id}/complete
//
// The worker has written every file to storage and lists them here. Only the
// keys travel — the bytes went straight from the render server to Bunny and
// never pass through this app.
export const POST = handle<Ctx>(async (req, { params }) => {
  assertRenderWorker(req);
  const body = await v.jsonBody(req);

  const raw = body.artifacts;
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new ApiError("bad_request", "artifacts must be a non-empty array.");
  }
  const artifacts: RenderArtifact[] = raw.map((a) => {
    const item = a as Record<string, unknown>;
    const format = item.format === "pdf" ? "pdf" : "png";
    if (typeof item.name !== "string" || typeof item.s3Key !== "string") {
      throw new ApiError("bad_request", "each artifact needs name and s3Key.");
    }
    return {
      name: item.name,
      format,
      s3Key: item.s3Key,
      sizeBytes: Number(item.sizeBytes ?? 0),
    };
  });

  await completeJob(params.id, String(body.workerId ?? ""), artifacts);
  return ok({ ok: true });
});
