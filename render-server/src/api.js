import { config } from "./config.js";

// The worker's entire relationship with the app server. It has no database
// credentials and no route to MySQL: every piece of state it needs arrives
// through these four calls.

async function call(path, body) {
  const res = await fetch(`${config.appOrigin}${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${config.workerSecret}`,
    },
    body: JSON.stringify({ workerId: config.workerId, ...body }),
  });
  if (res.status === 204) return null;
  const text = await res.text();
  let parsed = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    throw new Error(`${path} returned non-JSON (${res.status}): ${text.slice(0, 200)}`);
  }
  if (!res.ok) {
    const message = parsed?.error?.message ?? `HTTP ${res.status}`;
    const err = new Error(`${path}: ${message}`);
    err.status = res.status;
    throw err;
  }
  return parsed;
}

/** Claim one job, or null when the queue is empty. */
export const claimJob = () => call("/api/internal/render-jobs/next", {});

export const reportProgress = (jobId, progress, stage) =>
  call(`/api/internal/render-jobs/${jobId}/progress`, { progress, stage });

export const completeJob = (jobId, artifacts) =>
  call(`/api/internal/render-jobs/${jobId}/complete`, { artifacts });

export const failJob = (jobId, message, retryable) =>
  call(`/api/internal/render-jobs/${jobId}/fail`, { message, retryable });
