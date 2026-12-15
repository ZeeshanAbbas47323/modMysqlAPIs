import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { and, eq, inArray, lt, sql } from "drizzle-orm";
import { getSession } from "@/lib/server/auth";
import { getDb, isDbConfigured } from "@/lib/server/db";
import { gangSheetSessions, type GangSheetSessionRow } from "@/lib/server/schema";
import { DEFAULT_SHEET, normalizeHeight, SHEET_WIDTH_IN } from "@/lib/presets";
import type { Sheet, SheetConfig } from "@/lib/types";
import { allowedHeights, normalizeHeightFor, type Product } from "./products";
import { ApiError } from "./errors";
import { verifyHandoffToken, type HandoffClaims } from "./handoff";
import * as v from "./validate";
import type { SessionAsset } from "./validate";

// Persistence + access control for gang-sheet sessions.
//
// A session is the server-side mirror of what the builder holds in its Zustand
// store. Nothing here computes geometry, layout, or price: it stores the state
// the builder produced and hands it back. All maths stays in lib/units.ts,
// lib/nesting/*, lib/sheetStats.ts and lib/presets.ts, called unchanged.

const SESSION_TTL_MS = 14 * 24 * 60 * 60 * 1000; // 14 days
const TOKEN_BYTES = 32;

/** The state document persisted in `gang_sheet_sessions.state`. */
export interface SessionState {
  sheets: Sheet[];
  assets: SessionAsset[];
}

export interface GangSheetSession {
  id: string;
  status: GangSheetSessionRow["status"];
  revision: number;
  quantity: number;
  name: string | null;
  userId: string | null;
  /** Product this build is priced against. NULL on pre-catalogue sessions. */
  productId: string | null;
  externalCustomerId: string | null;
  /** Shopper's display name from the handoff token, printed on export sheets. */
  externalCustomerName: string | null;
  externalCartId: string | null;
  state: SessionState;
  createdAt: number;
  updatedAt: number;
  expiresAt: number;
}

function assertDb(): void {
  if (!isDbConfigured()) {
    throw new ApiError(
      "not_configured",
      "The database is not configured on this server."
    );
  }
}

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/**
 * A fresh, single-sheet state.
 *
 * Width and the starting height come from the product, so a 43" sublimation
 * session opens on a 43" sheet. With no product it reproduces the original
 * hardcoded defaults exactly.
 */
/**
 * The blank sheet a new session starts on.
 *
 * `requestedHeightIn` is the size the shopper already chose and is being
 * charged for on the storefront. Without it the session opened on the smallest
 * size regardless, so someone who paid for a 60" sheet designed on a 24" one.
 * It is snapped to a size the product actually sells rather than trusted
 * outright — the caller's ladder and ours can drift.
 */
export function emptyState(
  product?: Product,
  requestedHeightIn?: number
): SessionState {
  const widthIn = product?.widthIn ?? SHEET_WIDTH_IN;
  const heights = product ? allowedHeights(product) : [];
  // Open on the product's smallest size — the cheapest thing the shopper can
  // buy — falling back to the builder's own default when there is no product.
  const fallback = heights.length > 0 ? heights[0] : DEFAULT_SHEET.heightIn;
  const heightIn =
    requestedHeightIn === undefined
      ? fallback
      : product
        ? normalizeHeightFor(product, requestedHeightIn)
        : normalizeHeight(requestedHeightIn);

  return {
    sheets: [
      {
        id: randomBytes(8).toString("hex"),
        name: "Sheet 1",
        config: { ...DEFAULT_SHEET, widthIn, heightIn, dpi: (product?.dpi ?? DEFAULT_SHEET.dpi) as SheetConfig["dpi"] },
        elements: [],
      },
    ],
    assets: [],
  };
}

function toSession(row: GangSheetSessionRow): GangSheetSession {
  return {
    id: row.id,
    status: row.status,
    revision: row.revision,
    quantity: row.quantity,
    name: row.name,
    userId: row.userId,
    productId: row.productId,
    externalCustomerId: row.externalCustomerId,
    externalCustomerName: row.externalCustomerName,
    externalCartId: row.externalCartId,
    state: row.state as SessionState,
    createdAt: new Date(row.createdAt).getTime(),
    updatedAt: new Date(row.updatedAt).getTime(),
    expiresAt: new Date(row.expiresAt).getTime(),
  };
}

// ---------------------------------------------------------------------------
// Creation
// ---------------------------------------------------------------------------

export interface CreateSessionInput {
  /** Signed token minted by modfirst.com. Optional for standalone use. */
  handoffToken?: string;
  origin?: string;
  name?: string;
  quantity?: number;
  state?: SessionState;
  /** Product the storefront opened the builder for. Omit for the default. */
  product?: Product;
  /**
   * Sheet height the shopper picked on the storefront, in inches. Snapped to a
   * size the product sells; ignored when `state` is supplied, since that is a
   * build being restored rather than started.
   */
  heightIn?: number;
}

export interface CreatedSession {
  session: GangSheetSession;
  /** Raw bearer token — returned exactly once, never persisted in the clear. */
  token: string;
  claims: HandoffClaims | null;
}

export async function createSession(
  input: CreateSessionInput
): Promise<CreatedSession> {
  assertDb();

  const claims = input.handoffToken
    ? verifyHandoffToken(input.handoffToken)
    : null;

  // A signed-in builder account still takes precedence for ownership, so a
  // user's own history and gallery keep working exactly as before.
  const builderSession = await getSession();

  const token = randomBytes(TOKEN_BYTES).toString("base64url");
  const id = crypto.randomUUID();
  const state = input.state ?? emptyState(input.product, input.heightIn);
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS);

  await getDb().insert(gangSheetSessions).values({
    id,
    tokenHash: hashToken(token),
    userId: builderSession?.uid ?? null,
    productId: input.product?.id ?? null,
    externalCustomerId: claims?.customerId ?? null,
    externalCustomerName: claims?.customerName ?? null,
    externalCartId: claims?.cartId ?? null,
    origin: input.origin?.slice(0, 255) ?? null,
    status: "draft",
    revision: 0,
    state,
    quantity: input.quantity ?? 1,
    name: input.name ?? null,
    expiresAt,
  });

  const session = await loadById(id);
  return { session, token, claims };
}

// ---------------------------------------------------------------------------
// Loading + authorisation
// ---------------------------------------------------------------------------

async function loadById(id: string): Promise<GangSheetSession> {
  const rows = await getDb()
    .select()
    .from(gangSheetSessions)
    .where(eq(gangSheetSessions.id, id))
    .limit(1);
  if (!rows[0]) throw new ApiError("not_found", "Gang sheet session not found.");
  return toSession(rows[0]);
}

/** The bearer token for this session, from header or query string. */
export function readToken(req: Request): string | null {
  const header = req.headers.get("x-gang-sheet-token");
  if (header) return header.trim();
  const auth = req.headers.get("authorization") ?? "";
  if (auth.startsWith("Bearer ")) return auth.slice(7).trim();
  const qs = new URL(req.url).searchParams.get("token");
  return qs ? qs.trim() : null;
}

/**
 * Load a session and authorise the caller. Access is granted when EITHER:
 *  - the request carries the session's bearer token (the normal browser path), or
 *  - the request carries the builder's own gs_session cookie for the owning user.
 *
 * Anything else is a 404 rather than a 403 — an unauthorised caller should not
 * be able to probe which session ids exist.
 */
export async function requireSession(
  req: Request,
  id: string
): Promise<GangSheetSession> {
  assertDb();
  v.id(id, "sessionId");

  const rows = await getDb()
    .select()
    .from(gangSheetSessions)
    .where(eq(gangSheetSessions.id, id))
    .limit(1);
  const row = rows[0];
  if (!row) throw new ApiError("not_found", "Gang sheet session not found.");

  const token = readToken(req);
  let authorised = false;

  if (token) {
    const presented = Buffer.from(hashToken(token), "utf8");
    const stored = Buffer.from(row.tokenHash, "utf8");
    authorised =
      presented.length === stored.length && timingSafeEqual(presented, stored);
  }

  if (!authorised && row.userId) {
    const builderSession = await getSession();
    authorised = builderSession?.uid === row.userId;
  }

  if (!authorised) {
    throw new ApiError("not_found", "Gang sheet session not found.");
  }

  if (new Date(row.expiresAt).getTime() < Date.now()) {
    throw new ApiError("gone", "This gang sheet session has expired.");
  }

  return toSession(row);
}

/** Reject mutations against a session that has already been added to a cart. */
export function assertMutable(session: GangSheetSession): void {
  if (session.status === "finalized") {
    throw new ApiError(
      "conflict",
      "This gang sheet has already been added to the cart and can no longer be edited. Start a new session to make changes."
    );
  }
  if (session.status === "abandoned") {
    throw new ApiError("gone", "This gang sheet session was abandoned.");
  }
}

// ---------------------------------------------------------------------------
// Mutation
// ---------------------------------------------------------------------------

export interface SaveOptions {
  /**
   * Revision the caller believes it is editing. When supplied and stale, the
   * write is rejected with 409 so a second tab cannot silently clobber the
   * first. Omit for last-write-wins.
   */
  expectedRevision?: number;
  quantity?: number;
  name?: string | null;
}

/**
 * Persist new state, bumping the revision. The UPDATE is guarded by the
 * revision in its WHERE clause, so two concurrent writers cannot both succeed
 * — the loser gets a 409 rather than a lost update.
 */
export async function saveState(
  session: GangSheetSession,
  state: SessionState,
  opts: SaveOptions = {}
): Promise<GangSheetSession> {
  assertMutable(session);

  const expected = opts.expectedRevision ?? session.revision;
  if (expected !== session.revision) {
    throw new ApiError(
      "conflict",
      "This gang sheet changed in another tab or window. Reload before saving again.",
      { expectedRevision: expected, currentRevision: session.revision }
    );
  }

  const serialized = JSON.stringify(state);
  if (serialized.length > v.LIMITS.maxStateBytes) {
    throw new ApiError(
      "payload_too_large",
      `Gang sheet state exceeds ${Math.round(v.LIMITS.maxStateBytes / 1024 / 1024)} MB.`
    );
  }

  const result = await getDb()
    .update(gangSheetSessions)
    .set({
      state,
      revision: session.revision + 1,
      ...(opts.quantity !== undefined ? { quantity: opts.quantity } : {}),
      ...(opts.name !== undefined ? { name: opts.name } : {}),
      // Touching the session pushes its expiry out; active builds never lapse.
      expiresAt: new Date(Date.now() + SESSION_TTL_MS),
    })
    .where(
      and(
        eq(gangSheetSessions.id, session.id),
        eq(gangSheetSessions.revision, session.revision)
      )
    );

  // drizzle/mysql2 returns [ResultSetHeader, FieldPacket[]]. Zero affected rows
  // means the guarded revision moved on between our read and this write.
  // `revision` always changes, so affectedRows here equals matched rows.
  const [header] = result as unknown as [{ affectedRows: number }];
  if (header?.affectedRows === 0) {
    throw new ApiError(
      "conflict",
      "This gang sheet changed in another tab or window. Reload before saving again."
    );
  }

  return loadById(session.id);
}

/** Update only the session's metadata (quantity / name), still revision-guarded. */
export async function saveMeta(
  session: GangSheetSession,
  meta: { quantity?: number; name?: string | null }
): Promise<GangSheetSession> {
  return saveState(session, session.state, meta);
}

export async function markFinalized(sessionId: string): Promise<void> {
  await getDb()
    .update(gangSheetSessions)
    .set({ status: "finalized" })
    .where(eq(gangSheetSessions.id, sessionId));
}

export async function abandonSession(sessionId: string): Promise<void> {
  await getDb()
    .update(gangSheetSessions)
    .set({ status: "abandoned" })
    .where(eq(gangSheetSessions.id, sessionId));
}

/**
 * Delete expired sessions that were never turned into an order.
 *
 * Both `draft` (abandoned by inactivity) and `abandoned` (discarded explicitly)
 * qualify — neither has a cart item pointing at it. `finalized` is deliberately
 * excluded: gang_sheet_cart_items references those rows, and an order must
 * survive for reprints and support.
 *
 * Safe to call opportunistically.
 */
export async function pruneExpired(): Promise<void> {
  try {
    await getDb()
      .delete(gangSheetSessions)
      .where(
        and(
          inArray(gangSheetSessions.status, ["draft", "abandoned"]),
          lt(gangSheetSessions.expiresAt, sql`NOW()`)
        )
      );
  } catch (err) {
    console.error("[api/v1] pruneExpired failed:", err);
  }
}
