import { NextResponse } from "next/server";
import { handle, ok } from "@/lib/server/api/errors";
import * as v from "@/lib/server/api/validate";
import { assertRenderWorker, claimNextJob } from "@/lib/server/api/renderJobs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// POST /api/internal/render-jobs/next
//
// The render server's only way in. It holds no database credentials and has no
// route to MySQL; it polls here with `Authorization: Bearer <RENDER_WORKER_SECRET>`
// and gets back one job to work on, or 204 when the queue is empty.
//
// Deliberately not part of /api/v1: this is not a public contract, carries no
// CORS headers, and should never be reachable from a browser.
export const POST = handle(async (req: Request) => {
  assertRenderWorker(req);
  const body = await v.jsonBody(req);
  const workerId = String(body.workerId ?? "").slice(0, 64) || "unknown";

  const job = await claimNextJob(workerId);
  // 204 keeps an idle poll cheap — no body to parse when there is no work.
  if (!job) return new NextResponse(null, { status: 204 });
  return ok(job);
});
