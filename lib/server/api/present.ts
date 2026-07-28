import { presignGet, isS3Configured } from "@/lib/server/s3";
import { computePricing, computeStats, computeValidation } from "./calc";
import type { GangSheetSession } from "./sessionStore";

// Response shaping. One place decides what a session looks like on the wire, so
// every endpoint that returns one returns the same fields.

export interface PresentOptions {
  /** Include short-TTL presigned URLs for each asset (needed to render). */
  withAssetUrls?: boolean;
  /** Include derived stats/pricing/validation (one extra pass over state). */
  withDerived?: boolean;
}

/**
 * Assets on the wire carry a `url`, not the S3 key alone — the bucket is
 * private, so the browser needs a presigned GET to draw the image. TTL is
 * whatever S3_PRESIGN_TTL says (15 min by default), and clients are expected to
 * re-fetch the session when a URL goes stale.
 */
async function presentAssets(session: GangSheetSession, withUrls: boolean) {
  return Promise.all(
    session.state.assets.map(async (a) => ({
      id: a.id,
      name: a.name,
      mimeType: a.mimeType,
      naturalWidth: a.naturalWidth,
      naturalHeight: a.naturalHeight,
      sizeBytes: a.sizeBytes,
      dpi: a.dpi,
      bgRemoved: a.bgRemoved,
      upscaled: a.upscaled,
      cropped: a.cropped,
      textRemoved: a.textRemoved,
      createdAt: a.createdAt,
      url:
        withUrls && isS3Configured()
          ? await presignGet(a.s3Key).catch(() => null)
          : null,
    }))
  );
}

export async function presentSession(
  session: GangSheetSession,
  opts: PresentOptions = {}
) {
  const assets = await presentAssets(session, opts.withAssetUrls ?? true);

  const base = {
    id: session.id,
    status: session.status,
    revision: session.revision,
    quantity: session.quantity,
    name: session.name,
    externalCustomerId: session.externalCustomerId,
    externalCartId: session.externalCartId,
    createdAt: new Date(session.createdAt).toISOString(),
    updatedAt: new Date(session.updatedAt).toISOString(),
    expiresAt: new Date(session.expiresAt).toISOString(),
    sheets: session.state.sheets,
    assets,
  };

  if (!opts.withDerived) return base;

  return {
    ...base,
    // All three come from the builder's own modules — see lib/server/api/calc.ts
    stats: computeStats(session.state),
    pricing: computePricing(session.state, session.quantity),
    validation: computeValidation(session.state),
  };
}

/** Revision header so clients can cheaply detect they are behind. */
export function revisionHeader(session: GangSheetSession): Record<string, string> {
  return { "X-Session-Revision": String(session.revision) };
}
