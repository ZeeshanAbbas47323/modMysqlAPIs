import { createHmac, timingSafeEqual } from "node:crypto";
import { ApiError } from "./errors";

// Signed handoff between modfirst.com and the builder.
//
// The website mints a short-lived token identifying its customer and posts the
// visitor into the builder. The builder verifies the signature with a shared
// secret (STORE_HANDOFF_SECRET) and binds the resulting gang-sheet session to
// that customer — so the shopper never sees a second login.
//
// Format: base64url(payloadJson) + "." + base64url(hmacSha256)
// A compact, dependency-free JWS-alike. We use it rather than the `jose` JWT
// already in the repo because the website is a separate Node app that should be
// able to mint one in three lines with only node:crypto.

const MAX_SKEW_MS = 60_000; // tolerate a minute of clock drift between hosts

export interface HandoffClaims {
  /** The website's own customer id. Empty/absent = guest checkout. */
  customerId?: string;
  /**
   * Display name of the shopper, printed on the identification strip above
   * every exported sheet so a fulfilment desk can match film to order.
   * Optional — without it the strip simply omits the name.
   */
  customerName?: string;
  /** The website's cart id, so finalize can target an existing cart. */
  cartId?: string;
  /** Optional email, only used to link an existing builder account. */
  email?: string;
  /** Unix ms. Required. */
  issuedAt: number;
  /** Unix ms. Required — keep these short-lived (5 minutes is plenty). */
  expiresAt: number;
  /** Optional opaque value echoed back on the cart payload. */
  reference?: string;
}

function secret(): Buffer {
  const s = process.env.STORE_HANDOFF_SECRET;
  if (!s || s.length < 32) {
    throw new ApiError(
      "not_configured",
      "Website integration is not configured on this server (STORE_HANDOFF_SECRET missing or too short)."
    );
  }
  return Buffer.from(s, "utf8");
}

/** True when the shared secret is present, so callers can degrade gracefully. */
export function isHandoffConfigured(): boolean {
  const s = process.env.STORE_HANDOFF_SECRET;
  return Boolean(s && s.length >= 32);
}

function b64url(buf: Buffer): string {
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromB64url(s: string): Buffer {
  return Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64");
}

function sign(payload: string): string {
  return b64url(createHmac("sha256", secret()).update(payload).digest());
}

/**
 * Mint a handoff token. Exposed so this repo's own tests/tooling can produce
 * one; in production modfirst.com mints it with the same shared secret.
 */
export function createHandoffToken(claims: HandoffClaims): string {
  const payload = b64url(Buffer.from(JSON.stringify(claims), "utf8"));
  return `${payload}.${sign(payload)}`;
}

/** Verify a handoff token, throwing ApiError on any problem. */
export function verifyHandoffToken(token: string): HandoffClaims {
  const parts = token.split(".");
  if (parts.length !== 2) {
    throw new ApiError("unauthorized", "Malformed handoff token.");
  }
  const [payload, signature] = parts;

  const expected = Buffer.from(sign(payload), "utf8");
  const received = Buffer.from(signature, "utf8");
  if (
    expected.length !== received.length ||
    !timingSafeEqual(expected, received)
  ) {
    throw new ApiError("unauthorized", "Handoff token signature is invalid.");
  }

  let claims: HandoffClaims;
  try {
    claims = JSON.parse(fromB64url(payload).toString("utf8"));
  } catch {
    throw new ApiError("unauthorized", "Handoff token payload is not valid JSON.");
  }

  const now = Date.now();
  if (typeof claims.expiresAt !== "number" || typeof claims.issuedAt !== "number") {
    throw new ApiError("unauthorized", "Handoff token is missing issuedAt/expiresAt.");
  }
  if (claims.expiresAt < now - MAX_SKEW_MS) {
    throw new ApiError("unauthorized", "Handoff token has expired.");
  }
  if (claims.issuedAt > now + MAX_SKEW_MS) {
    throw new ApiError("unauthorized", "Handoff token is not valid yet.");
  }
  return claims;
}

// ---------------------------------------------------------------------------
// Outbound signature — the other direction.
// ---------------------------------------------------------------------------

/**
 * Sign a finalized cart payload so modfirst.com can trust the price without a
 * server-to-server round trip. The website recomputes this HMAC over the exact
 * same canonical string; a mismatch means the payload was tampered with in the
 * browser.
 *
 * Canonical string is field-ordered and explicit — never JSON.stringify of an
 * object, whose key order is not guaranteed across runtimes.
 */
export function signCartPayload(input: {
  orderId: string;
  sessionId: string;
  quantity: number;
  unitPriceCents: number;
  totalPriceCents: number;
  currency: string;
  issuedAt: number;
}): string {
  const canonical = [
    "v1",
    input.orderId,
    input.sessionId,
    String(input.quantity),
    String(input.unitPriceCents),
    String(input.totalPriceCents),
    input.currency,
    String(input.issuedAt),
  ].join("|");
  return sign(canonical);
}

/** Constant-time check of a cart payload signature (used by the verify route). */
export function verifyCartSignature(
  input: Parameters<typeof signCartPayload>[0],
  signature: string
): boolean {
  const expected = Buffer.from(signCartPayload(input), "utf8");
  const received = Buffer.from(signature, "utf8");
  return expected.length === received.length && timingSafeEqual(expected, received);
}

/**
 * Server-to-server auth for store callbacks (e.g. reading a cart item back
 * during checkout). The website sends `Authorization: Bearer <STORE_API_KEY>`.
 */
export function assertStoreApiKey(req: Request): void {
  const configured = process.env.STORE_API_KEY;
  if (!configured || configured.length < 32) {
    throw new ApiError(
      "not_configured",
      "Server-to-server access is not configured (STORE_API_KEY missing or too short)."
    );
  }
  const header = req.headers.get("authorization") ?? "";
  const presented = header.startsWith("Bearer ") ? header.slice(7) : "";
  const a = Buffer.from(configured, "utf8");
  const b = Buffer.from(presented, "utf8");
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    throw new ApiError("unauthorized", "Invalid or missing store API key.");
  }
}
