import { ApiError } from "./errors";

// In-process token bucket, keyed by caller + route bucket.
//
// SCOPE NOTE: this is per Node process. Behind several instances (PM2 cluster,
// multiple ECS tasks) each gets its own counters, so the effective limit is
// N × the configured value. It is a cheap abuse brake, not a billing control.
// For a hard global limit, put the same buckets in Redis or enforce them at the
// load balancer / WAF — the call sites below do not change.

interface Bucket {
  tokens: number;
  updatedAt: number;
}

const buckets = new Map<string, Bucket>();
let lastSweep = Date.now();
const SWEEP_INTERVAL_MS = 60_000;

/** Drop buckets that have been idle long enough to be back at full capacity. */
function sweep(now: number): void {
  if (now - lastSweep < SWEEP_INTERVAL_MS) return;
  lastSweep = now;
  for (const [key, b] of buckets) {
    if (now - b.updatedAt > 10 * 60_000) buckets.delete(key);
  }
}

export interface RateLimitRule {
  /** Bucket capacity — the most requests allowed in a burst. */
  limit: number;
  /** Window the bucket refills over, in milliseconds. */
  windowMs: number;
}

export const RATE_LIMITS = {
  /** Creating sessions is the most abusable route (it writes a row). */
  createSession: { limit: 20, windowMs: 60_000 },
  /** State writes happen on autosave, so they need generous headroom. */
  mutate: { limit: 240, windowMs: 60_000 },
  /** Reads are cheap. */
  read: { limit: 600, windowMs: 60_000 },
  /** Nesting is CPU-bound — the one route worth throttling tightly. */
  compute: { limit: 60, windowMs: 60_000 },
  /** Finalize writes a cart item and uploads; low volume by nature. */
  finalize: { limit: 30, windowMs: 60_000 },
} satisfies Record<string, RateLimitRule>;

/**
 * Best-effort client identity. Trusts x-forwarded-for only because this app is
 * expected to sit behind a proxy it controls; the left-most entry is the client.
 */
export function clientKey(req: Request): string {
  const fwd = req.headers.get("x-forwarded-for");
  if (fwd) return fwd.split(",")[0].trim();
  return (
    req.headers.get("x-real-ip") ??
    req.headers.get("cf-connecting-ip") ??
    "unknown"
  );
}

/**
 * Consume one token. Throws ApiError("rate_limited") with Retry-After when the
 * bucket is empty.
 */
export function rateLimit(
  req: Request,
  bucketName: keyof typeof RATE_LIMITS,
  /** Extra scope, e.g. the session id, so one tenant cannot starve another. */
  scope = ""
): void {
  const rule = RATE_LIMITS[bucketName];
  const now = Date.now();
  sweep(now);

  const key = `${bucketName}:${scope}:${clientKey(req)}`;
  const bucket = buckets.get(key) ?? { tokens: rule.limit, updatedAt: now };

  // Refill proportionally to elapsed time.
  const refill = ((now - bucket.updatedAt) / rule.windowMs) * rule.limit;
  bucket.tokens = Math.min(rule.limit, bucket.tokens + refill);
  bucket.updatedAt = now;

  if (bucket.tokens < 1) {
    const waitMs = ((1 - bucket.tokens) / rule.limit) * rule.windowMs;
    buckets.set(key, bucket);
    throw new ApiError(
      "rate_limited",
      "Too many requests — slow down and try again shortly.",
      undefined,
      { "Retry-After": String(Math.max(1, Math.ceil(waitMs / 1000))) }
    );
  }

  bucket.tokens -= 1;
  buckets.set(key, bucket);
}
