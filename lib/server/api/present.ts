import { presignGet, isStorageConfigured } from "@/lib/server/storage";
import { renderMode } from "./renderMode";
import { computeSessionPricing, computeStats, computeValidation } from "./calc";
import { allowedHeights, resolveProduct } from "./products";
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
 * whatever STORAGE_URL_TTL says (15 min by default), and clients are expected to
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
        withUrls && isStorageConfigured()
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

  // The builder needs the product's roll width and its legal heights to render
  // the sheet and populate the size dropdown, so every session carries them.
  const product = await resolveProduct(session.productId);

  const base = {
    id: session.id,
    status: session.status,
    revision: session.revision,
    quantity: session.quantity,
    name: session.name,
    product: {
      id: product.id,
      slug: product.slug,
      name: product.name,
      widthIn: product.widthIn,
      dpi: product.dpi,
      currency: product.currency,
      /** Legal sheet heights, ascending — the builder's size dropdown. */
      heights: allowedHeights(product),
      bleedIn: product.bleedIn,
      safeZoneIn: product.safeZoneIn,
    },
    // Whether this deployment lets the render server do the rasterising.
    serverRender: renderMode(),
    externalCustomerId: session.externalCustomerId,
    externalCustomerName: session.externalCustomerName,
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
    pricing: await computeSessionPricing(session.state, session.quantity, session.productId),
    validation: computeValidation(session.state),
  };
}

/** Revision header so clients can cheaply detect they are behind. */
export function revisionHeader(session: GangSheetSession): Record<string, string> {
  return { "X-Session-Revision": String(session.revision) };
}
