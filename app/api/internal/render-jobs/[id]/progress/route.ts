import { handle, ok } from "@/lib/server/api/errors";
import * as v from "@/lib/server/api/validate";
import { assertRenderWorker, reportProgress } from "@/lib/server/api/renderJobs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: { id: string } };

// POST /api/internal/render-jobs/{id}/progress
//
// Progress ping, and the heartbeat that keeps the worker's claim alive. A
// running job that stops reporting is handed to another worker.
export const POST = handle<Ctx>(async (req, { params }) => {
  assertRenderWorker(req);
  const body = await v.jsonBody(req);
  await reportProgress(
    params.id,
    String(body.workerId ?? ""),
    Number(body.progress ?? 0),
    body.stage === undefined || body.stage === null ? null : String(body.stage)
  );
  return ok({ ok: true });
});
