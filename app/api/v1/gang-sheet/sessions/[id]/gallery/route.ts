import { randomBytes } from "node:crypto";
import { and, desc, eq, ne, or } from "drizzle-orm";
import { corsHeaders, preflight } from "@/lib/server/api/cors";
import { ApiError, handle, ok } from "@/lib/server/api/errors";
import { revisionHeader } from "@/lib/server/api/present";
import { rateLimit } from "@/lib/server/api/rateLimit";
import {
  assertMutable,
  requireSession,
  saveState,
  type SessionState,
} from "@/lib/server/api/sessionStore";
import * as v from "@/lib/server/api/validate";
import type { SessionAsset } from "@/lib/server/api/validate";
import { getDb } from "@/lib/server/db";
import { gangSheetSessions } from "@/lib/server/schema";
import { copyObject, isStorageConfigured, presignGet } from "@/lib/server/storage";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Ctx = { params: { id: string } };

// The shopper's design library: everything they have uploaded in EARLIER
// sessions, so a returning customer can re-use artwork instead of finding and
// uploading the same file again.
//
// Identity comes from the session itself — the storefront customer id when the
// handoff carried one, otherwise the signed-in builder account. A session with
// neither is a one-off guest build and simply has no history, which is the
// correct answer rather than an error.

/** How many past sessions to scan. Keeps the query bounded for heavy users. */
const MAX_SESSIONS = 40;
/** Ceiling on returned designs, newest first. */
const MAX_ITEMS = 200;

interface GalleryItem extends SessionAsset {
  /** Session the design was originally uploaded to. */
  sourceSessionId: string;
}

/**
 * Designs from the caller's other sessions, newest first and de-duplicated.
 *
 * The same file re-used across three orders should appear once, so entries are
 * keyed on name + byte size + pixel dimensions. That is deliberately not a
 * content hash: we never read the bytes, and two genuinely different files that
 * agree on all four would be indistinguishable to the shopper anyway.
 */
async function loadHistory(session: {
  id: string;
  userId: string | null;
  externalCustomerId: string | null;
}): Promise<GalleryItem[]> {
  const identity = [];
  if (session.externalCustomerId) {
    identity.push(eq(gangSheetSessions.externalCustomerId, session.externalCustomerId));
  }
  if (session.userId) {
    identity.push(eq(gangSheetSessions.userId, session.userId));
  }
  // No identity: a guest with no storefront customer id. Nothing to show.
  if (identity.length === 0) return [];

  const rows = await getDb()
    .select({
      id: gangSheetSessions.id,
      state: gangSheetSessions.state,
      updatedAt: gangSheetSessions.updatedAt,
    })
    .from(gangSheetSessions)
    .where(
      and(
        identity.length === 1 ? identity[0] : or(...identity),
        // The current session's own designs are already in the sidebar.
        ne(gangSheetSessions.id, session.id)
      )
    )
    .orderBy(desc(gangSheetSessions.updatedAt))
    .limit(MAX_SESSIONS);

  const seen = new Set<string>();
  const items: GalleryItem[] = [];

  for (const row of rows) {
    const state = row.state as SessionState | null;
    for (const asset of state?.assets ?? []) {
      const key = `${asset.name}|${asset.sizeBytes}|${asset.naturalWidth}x${asset.naturalHeight}`;
      if (seen.has(key)) continue;
      seen.add(key);
      items.push({ ...asset, sourceSessionId: row.id });
      if (items.length >= MAX_ITEMS) return items;
    }
  }
  return items;
}

export const OPTIONS = preflight;

// GET /api/v1/gang-sheet/sessions/{id}/gallery
//
// The shopper's previously uploaded designs, each with a presigned thumbnail
// URL. Empty for a guest with no customer id — not an error.
export const GET = handle<Ctx>(async (req, { params }) => {
  rateLimit(req, "read", params.id);
  const session = await requireSession(req, params.id);

  const history = await loadHistory(session);
  const inSession = new Set(session.state.assets.map((a) => a.id));

  const items = await Promise.all(
    history.map(async (a) => ({
      id: a.id,
      name: a.name,
      mimeType: a.mimeType,
      naturalWidth: a.naturalWidth,
      naturalHeight: a.naturalHeight,
      sizeBytes: a.sizeBytes,
      dpi: a.dpi,
      createdAt: a.createdAt,
      sourceSessionId: a.sourceSessionId,
      /** True when this design is already on the current sheet's library. */
      alreadyImported: inSession.has(a.id),
      url: isStorageConfigured() ? await presignGet(a.s3Key).catch(() => null) : null,
    }))
  );

  return ok({ items, total: items.length }, 200, {
    ...corsHeaders(req),
    ...revisionHeader(session),
  });
});

// POST /api/v1/gang-sheet/sessions/{id}/gallery
//
// Import a design from the shopper's history into this session.
//
// The object is COPIED into this session's own prefix rather than referenced,
// so the two sessions stay independent: deleting the older one (or its expiry
// sweeping it away) can never leave this build pointing at missing bytes.
//
// Body: { assetId }  — the id from GET /gallery
//
// Idempotent: importing a design that is already here returns it unchanged.
export const POST = handle<Ctx>(async (req, { params }) => {
  rateLimit(req, "mutate", params.id);
  const session = await requireSession(req, params.id);
  assertMutable(session);

  if (!isStorageConfigured()) {
    throw new ApiError("not_configured", "File storage is not configured.");
  }

  const body = await v.jsonBody(req);
  const assetId = v.id(body.assetId, "assetId");

  const existing = session.state.assets.find((a) => a.id === assetId);
  if (existing) {
    return ok(
      {
        asset: { ...existing, url: await presignGet(existing.s3Key).catch(() => null) },
        imported: false,
      },
      200,
      corsHeaders(req)
    );
  }

  if (session.state.assets.length >= v.LIMITS.maxAssets) {
    throw new ApiError(
      "unprocessable",
      `A session may hold at most ${v.LIMITS.maxAssets} designs.`
    );
  }

  const history = await loadHistory(session);
  const source = history.find((a) => a.id === assetId);
  if (!source) {
    // Only the caller's own history is reachable, so an unknown id is either a
    // typo or an attempt to reach someone else's design. Both are 404.
    throw new ApiError("not_found", "That design is not in your library.");
  }

  // Fresh id so the copy is independent of the original.
  const newId = randomBytes(8).toString("hex");
  const newKey = `gang-sheets/${session.id}/assets/${newId}`;

  try {
    await copyObject(source.s3Key, newKey);
  } catch (err) {
    console.error("[api/v1] gallery copy failed:", source.s3Key, "->", newKey, err);
    throw new ApiError(
      "internal",
      "Could not copy that design into this gang sheet. Try uploading it again."
    );
  }

  const asset: SessionAsset = {
    id: newId,
    name: source.name,
    s3Key: newKey,
    mimeType: source.mimeType,
    naturalWidth: source.naturalWidth,
    naturalHeight: source.naturalHeight,
    sizeBytes: source.sizeBytes,
    createdAt: Date.now(),
    dpi: source.dpi,
    bgRemoved: source.bgRemoved,
    upscaled: source.upscaled,
    cropped: source.cropped,
    textRemoved: source.textRemoved,
  };

  const updated = await saveState(session, {
    ...session.state,
    assets: [...session.state.assets, asset],
  });

  return ok(
    {
      asset: { ...asset, url: await presignGet(newKey).catch(() => null) },
      imported: true,
      revision: updated.revision,
    },
    201,
    { ...corsHeaders(req), ...revisionHeader(updated) }
  );
});
