import { handle, ok } from "@/lib/server/api/errors";
import * as v from "@/lib/server/api/validate";
import { assertRenderWorker, failJob } from "@/lib/server/api/renderJobs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: { id: string } };

// POST /api/internal/render-jobs/{id}/fail
//
// `retryable` decides whether the job goes back on the queue (a transient
// storage error) or is closed out (bad payload, missing asset) — retrying that
// one forever would just block the queue.
export const POST = handle<Ctx>(async (req, { params }) => {
  assertRenderWorker(req);
  const body = await v.jsonBody(req);
  await failJob(
    params.id,
    String(body.workerId ?? ""),
    String(body.message ?? "Render failed."),
    body.retryable !== false
  );
  return ok({ ok: true });
});
