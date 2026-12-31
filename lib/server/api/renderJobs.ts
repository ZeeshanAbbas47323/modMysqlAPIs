import { and, asc, eq, lt, or, sql } from "drizzle-orm";
import { timingSafeEqual } from "node:crypto";
import { getDb } from "../db";
import { renderJobs } from "../schema";
import { ApiError } from "./errors";

// The render queue, owned entirely by the app server.
//
// The render server has no MySQL credentials and no route to port 3306: it
// claims work, reports progress and hands back artifacts over the internal
// HTTP endpoints, authenticated with RENDER_WORKER_SECRET. Keeping the database
// on one host means a second machine never has to be trusted with it, and the
// schema stays a private detail of this app.

/** A running job silent for this long is assumed dead and requeued. */
const STALE_MS = 120_000;
/** Give up after this many claims; something about the job itself is broken. */
const MAX_ATTEMPTS = 3;

export type RenderJobStatus = "queued" | "running" | "done" | "failed";

export interface RenderArtifact {
  name: string;
  format: "png" | "pdf";
  s3Key: string;
  sizeBytes: number;
}

/**
 * Everything the renderer needs, captured at enqueue time.
 *
 * Self-contained on purpose: the shopper can keep editing — or abandon — the
 * session while the job is in flight, and the file that comes out is still the
 * sheet they pressed Export on.
 */
export interface RenderPayload {
  orderId: string;
  /**
   * Where the finished files go. finalize() only accepts artifacts under the
   * session's own order prefix, so the worker is told it rather than left to
   * invent one — otherwise a server-rendered sheet cannot be attached to the
   * cart item it was rendered for.
   */
  prefix: string;
  dpi: number;
  formats: ("png" | "pdf")[];
  includeBackground: boolean;
  cropMarks: boolean;
  includeBleed: boolean;
  name: string;
  /** Asset bytes live in storage; the renderer fetches them by key. */
  assets: { id: string; s3Key: string; mimeType: string }[];
  sheets: {
    name: string;
    header?: string;
    widthIn: number;
    heightIn: number;
    background: string | null;
    elements: unknown[];
  }[];
}

export interface RenderJobView {
  id: string;
  orderId: string;
  status: RenderJobStatus;
  progress: number;
  stage: string | null;
  error: string | null;
  artifacts: RenderArtifact[] | null;
  createdAt: number;
  finishedAt: number | null;
}

/** Server-to-server auth for the render worker. */
export function assertRenderWorker(req: Request): void {
  const configured = process.env.RENDER_WORKER_SECRET;
  if (!configured || configured.length < 32) {
    throw new ApiError(
      "not_configured",
      "Render worker access is not configured (RENDER_WORKER_SECRET missing or too short)."
    );
  }
  const header = req.headers.get("authorization") ?? "";
  const presented = header.startsWith("Bearer ") ? header.slice(7) : "";
  const a = Buffer.from(configured, "utf8");
  const b = Buffer.from(presented, "utf8");
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    throw new ApiError("unauthorized", "Invalid or missing render worker secret.");
  }
}

export function isRenderQueueConfigured(): boolean {
  const s = process.env.RENDER_WORKER_SECRET;
  return Boolean(s && s.length >= 32);
}

function view(row: typeof renderJobs.$inferSelect): RenderJobView {
  return {
    id: row.id,
    orderId: row.orderId,
    status: row.status,
    progress: row.progress,
    stage: row.stage,
    error: row.error,
    artifacts: (row.artifacts as RenderArtifact[] | null) ?? null,
    createdAt: new Date(row.createdAt).getTime(),
    finishedAt: row.finishedAt ? new Date(row.finishedAt).getTime() : null,
  };
}

/**
 * Queue a render. Idempotent on orderId: pressing Export twice, or a retried
 * request, returns the job already in flight rather than rendering the same
 * sheet again.
 */
export async function enqueueRenderJob(input: {
  payload: RenderPayload;
  sessionId?: string | null;
  userId?: string | null;
}): Promise<RenderJobView> {
  const db = getDb();
  const orderId = input.payload.orderId;

  const existing = await db
    .select()
    .from(renderJobs)
    .where(eq(renderJobs.orderId, orderId))
    .limit(1);
  if (existing[0]) return view(existing[0]);

  const id = crypto.randomUUID();
  await db.insert(renderJobs).values({
    id,
    orderId,
    sessionId: input.sessionId ?? null,
    userId: input.userId ?? null,
    status: "queued",
    payload: input.payload,
  });
  const [row] = await db.select().from(renderJobs).where(eq(renderJobs.id, id)).limit(1);
  return view(row);
}

/**
 * Hand the oldest queued job to a worker.
 *
 * The claim is a conditional UPDATE rather than a SELECT followed by an UPDATE,
 * so two workers polling at the same moment cannot take the same job: only one
 * of them sees a matched row.
 */
export async function claimNextJob(
  workerId: string
): Promise<{ id: string; orderId: string; payload: RenderPayload } | null> {
  const db = getDb();

  // Reclaim anything a dead worker was holding before looking for new work.
  await db
    .update(renderJobs)
    .set({ status: "queued", workerId: null, claimedAt: null, heartbeatAt: null })
    .where(
      and(
        eq(renderJobs.status, "running"),
        lt(renderJobs.heartbeatAt, new Date(Date.now() - STALE_MS))
      )
    );

  for (let attempt = 0; attempt < 5; attempt++) {
    const candidates = await db
      .select({ id: renderJobs.id })
      .from(renderJobs)
      .where(eq(renderJobs.status, "queued"))
      .orderBy(asc(renderJobs.createdAt))
      .limit(1);
    const candidate = candidates[0];
    if (!candidate) return null;

    const now = new Date();
    await db
      .update(renderJobs)
      .set({
        status: "running",
        workerId,
        claimedAt: now,
        heartbeatAt: now,
        attempts: sql`${renderJobs.attempts} + 1`,
        error: null,
      })
      // The status check is what makes the claim exclusive.
      .where(and(eq(renderJobs.id, candidate.id), eq(renderJobs.status, "queued")));

    const [row] = await db
      .select()
      .from(renderJobs)
      .where(eq(renderJobs.id, candidate.id))
      .limit(1);

    // Whether the claim landed is read back from the row rather than from the
    // update's return value: drivers disagree about what they report there, and
    // guessing wrong is silent — the job flips to running, nothing is handed to
    // a worker, and it cycles between running and queued forever.
    if (!row || row.status !== "running" || row.workerId !== workerId) {
      continue; // another worker got there first — try the next
    }

    // A job that keeps being claimed and never finishes is poison; stop it from
    // occupying the queue forever.
    if (row.attempts > MAX_ATTEMPTS) {
      await db
        .update(renderJobs)
        .set({
          status: "failed",
          error: `Gave up after ${MAX_ATTEMPTS} attempts.`,
          finishedAt: new Date(),
          workerId: null,
        })
        .where(eq(renderJobs.id, row.id));
      continue;
    }

    return { id: row.id, orderId: row.orderId, payload: row.payload as RenderPayload };
  }
  return null;
}

/** Progress ping. Doubles as the heartbeat that keeps the claim alive. */
export async function reportProgress(
  jobId: string,
  workerId: string,
  progress: number,
  stage: string | null
): Promise<void> {
  await getDb()
    .update(renderJobs)
    .set({
      progress: Math.max(0, Math.min(100, Math.round(progress))),
      stage: stage?.slice(0, 64) ?? null,
      heartbeatAt: new Date(),
    })
    .where(and(eq(renderJobs.id, jobId), eq(renderJobs.workerId, workerId)));
}

export async function completeJob(
  jobId: string,
  workerId: string,
  artifacts: RenderArtifact[]
): Promise<void> {
  const db = getDb();
  // Check the claim before writing, for the same reason the claim itself reads
  // the row back: the update's return value is not a reliable count here.
  const [before] = await db
    .select({ workerId: renderJobs.workerId })
    .from(renderJobs)
    .where(eq(renderJobs.id, jobId))
    .limit(1);
  if (!before || before.workerId !== workerId) {
    // The claim was taken away (worker was presumed dead). Say so rather than
    // letting the worker believe it delivered.
    throw new ApiError("conflict", "This job is no longer claimed by that worker.");
  }

  await db
    .update(renderJobs)
    .set({
      status: "done",
      artifacts,
      progress: 100,
      stage: null,
      error: null,
      finishedAt: new Date(),
      heartbeatAt: new Date(),
    })
    .where(and(eq(renderJobs.id, jobId), eq(renderJobs.workerId, workerId)));
}

/**
 * Report a failure. Retryable failures go back on the queue until the attempt
 * limit; the rest are terminal.
 */
export async function failJob(
  jobId: string,
  workerId: string,
  message: string,
  retryable: boolean
): Promise<void> {
  const db = getDb();
  const [row] = await db.select().from(renderJobs).where(eq(renderJobs.id, jobId)).limit(1);
  if (!row) throw new ApiError("not_found", "Render job not found.");

  const giveUp = !retryable || row.attempts >= MAX_ATTEMPTS;
  await db
    .update(renderJobs)
    .set(
      giveUp
        ? {
            status: "failed",
            error: message.slice(0, 2000),
            finishedAt: new Date(),
            workerId: null,
          }
        : { status: "queued", error: message.slice(0, 2000), workerId: null, claimedAt: null }
    )
    .where(and(eq(renderJobs.id, jobId), eq(renderJobs.workerId, workerId)));
}

export async function getJobByOrderId(orderId: string): Promise<RenderJobView | null> {
  const [row] = await getDb()
    .select()
    .from(renderJobs)
    .where(eq(renderJobs.orderId, orderId))
    .limit(1);
  return row ? view(row) : null;
}

/** Queue depth, for the health endpoint and for deciding when to add workers. */
export async function queueStats(): Promise<{
  queued: number;
  running: number;
  oldestQueuedAgeMs: number | null;
}> {
  const db = getDb();
  const rows = await db
    .select({ status: renderJobs.status, createdAt: renderJobs.createdAt })
    .from(renderJobs)
    .where(or(eq(renderJobs.status, "queued"), eq(renderJobs.status, "running")));
  const queued = rows.filter((r) => r.status === "queued");
  const oldest = queued.reduce<number | null>((acc, r) => {
    const t = new Date(r.createdAt).getTime();
    return acc === null || t < acc ? t : acc;
  }, null);
  return {
    queued: queued.length,
    running: rows.length - queued.length,
    oldestQueuedAgeMs: oldest === null ? null : Date.now() - oldest,
  };
}
