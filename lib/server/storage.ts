import { createHash, createHmac, timingSafeEqual } from "node:crypto";

// Private object storage for gallery assets + exported files, on Bunny Edge
// Storage.
//
// Bunny is NOT S3-compatible: it is a plain HTTP API (PUT/GET/DELETE against
// storage.bunnycdn.com with an `AccessKey` header) with no SDK, no presigned
// URLs, and no server-side copy. Two of those gaps shape this module:
//
//   * No presigned uploads. `presignPut` returns an HMAC-signed URL pointing at
//     our own /api/storage route, which streams the body through to Bunny. The
//     browser contract is unchanged — still a plain `PUT` of the bytes to a URL
//     that expires — so callers did not have to change when S3 went away.
//
//   * No presigned downloads. `presignGet` signs the same proxy route by
//     default. Set BUNNY_TOKEN_KEY to serve reads straight from the Bunny CDN
//     with its own token authentication instead (see docs/BUNNY-SETUP.md).
//
// Objects are never public: the storage zone requires the access key, and the
// pull zone in front of it must have token authentication switched on.

/** Bunny's default region. Zones in other regions use a `xx.` prefix. */
const DEFAULT_API_HOST = "https://storage.bunnycdn.com";
const SIGNED_TTL = Number(process.env.STORAGE_URL_TTL ?? 900); // 15 min

export function zone(): string {
  const z = process.env.BUNNY_STORAGE_ZONE;
  if (!z) throw new Error("Missing required env var BUNNY_STORAGE_ZONE");
  return z;
}

function accessKey(): string {
  const k = process.env.BUNNY_STORAGE_ACCESS_KEY;
  if (!k) throw new Error("Missing required env var BUNNY_STORAGE_ACCESS_KEY");
  return k;
}

/**
 * The Storage API host — NOT the CDN hostname.
 *
 * `<zone>.b-cdn.net` and any custom CDN domain are pull-zone addresses: they
 * serve reads but reject the storage API entirely, so a value like that in
 * BUNNY_STORAGE_ENDPOINT is ignored rather than silently 401-ing every upload.
 */
function apiHost(): string {
  const explicit = process.env.BUNNY_STORAGE_ENDPOINT?.trim().replace(/\/+$/, "");
  if (explicit && !/b-cdn\.net$/i.test(explicit) && /storage\.bunnycdn\.com$/i.test(explicit)) {
    return explicit;
  }
  const region = process.env.BUNNY_STORAGE_REGION?.trim().toLowerCase();
  return region ? `https://${region}.storage.bunnycdn.com` : DEFAULT_API_HOST;
}

/** Public CDN base for this zone, used for record-keeping and token-auth reads. */
function cdnBase(): string | null {
  const url = process.env.BUNNY_CDN_URL?.trim().replace(/\/+$/, "");
  return url || null;
}

export function isStorageConfigured(): boolean {
  return Boolean(
    process.env.BUNNY_STORAGE_ZONE && process.env.BUNNY_STORAGE_ACCESS_KEY
  );
}

/**
 * Canonical CDN URL — stored for record-keeping only. Actual reads always go
 * through a fresh signed URL from `presignGet`, because the zone is private.
 */
export function publicUrl(key: string): string {
  const base = cdnBase();
  return base ? `${base}/${encodeKey(key)}` : `${apiHost()}/${zone()}/${encodeKey(key)}`;
}

/** Percent-encode each path segment while leaving the "/" separators intact. */
function encodeKey(key: string): string {
  return key.split("/").map(encodeURIComponent).join("/");
}

/** Reject anything that could escape the key namespace. */
export function isSafeKey(key: string): boolean {
  return (
    key.length > 0 &&
    key.length <= 1024 &&
    !key.startsWith("/") &&
    !key.split("/").some((s) => s === "" || s === "." || s === "..")
  );
}

function objectUrl(key: string): string {
  return `${apiHost()}/${zone()}/${encodeKey(key)}`;
}

// ---- storage operations ---------------------------------------------------

export async function putObject(
  key: string,
  body: Buffer | Uint8Array,
  contentType: string
): Promise<void> {
  const res = await fetch(objectUrl(key), {
    method: "PUT",
    headers: { AccessKey: accessKey(), "Content-Type": contentType },
    // Bunny wants the raw bytes; a Uint8Array view must be copied so its
    // byteOffset is not lost.
    body: new Uint8Array(body),
  });
  if (!res.ok) {
    throw new Error(`Bunny upload failed (${res.status}): ${await res.text()}`);
  }
}

/**
 * Raw GET against the storage zone. The Response is returned unread so callers
 * can stream it — a rendered gang sheet is hundreds of megabytes and must never
 * be buffered in the app.
 */
export async function getObject(key: string): Promise<Response> {
  return fetch(objectUrl(key), { headers: { AccessKey: accessKey() } });
}

/** Streaming PUT used by the upload proxy. */
export async function putObjectStream(
  key: string,
  body: ReadableStream<Uint8Array>,
  contentType: string
): Promise<Response> {
  return fetch(objectUrl(key), {
    method: "PUT",
    headers: { AccessKey: accessKey(), "Content-Type": contentType },
    body,
    // Required by undici to send a stream body.
    duplex: "half",
  } as RequestInit & { duplex: "half" });
}

export async function deleteObject(key: string): Promise<void> {
  const res = await fetch(objectUrl(key), {
    method: "DELETE",
    headers: { AccessKey: accessKey() },
  });
  // 404 means the object is already gone, which is the caller's desired state.
  if (!res.ok && res.status !== 404) {
    throw new Error(`Bunny delete failed (${res.status}): ${await res.text()}`);
  }
}

/**
 * Bunny has no server-side copy, so the bytes are streamed through this process
 * from the source object into the destination one.
 */
export async function copyObject(fromKey: string, toKey: string): Promise<void> {
  const src = await getObject(fromKey);
  if (!src.ok || !src.body) {
    throw new Error(`Bunny copy source unreadable (${src.status}): ${fromKey}`);
  }
  const res = await putObjectStream(
    toKey,
    src.body,
    src.headers.get("content-type") ?? "application/octet-stream"
  );
  if (!res.ok) {
    throw new Error(`Bunny copy failed (${res.status}): ${await res.text()}`);
  }
}

interface BunnyEntry {
  ObjectName: string;
  IsDirectory: boolean;
}

/**
 * Every object key under `prefix`, recursively.
 *
 * Bunny lists one directory at a time and marks sub-directories with
 * `IsDirectory`, so this walks the tree rather than issuing one flat query the
 * way S3's ListObjectsV2 allowed.
 */
export async function listPrefix(prefix: string): Promise<string[]> {
  const dir = prefix.endsWith("/") || prefix === "" ? prefix : `${prefix}/`;
  const res = await fetch(`${apiHost()}/${zone()}/${encodeKey(dir)}`, {
    headers: { AccessKey: accessKey() },
  });
  // A missing directory is an empty listing, not an error.
  if (res.status === 404) return [];
  if (!res.ok) {
    throw new Error(`Bunny list failed (${res.status}): ${await res.text()}`);
  }
  const entries = (await res.json()) as BunnyEntry[];
  const out: string[] = [];
  for (const entry of entries) {
    const key = `${dir}${entry.ObjectName}`;
    if (entry.IsDirectory) out.push(...(await listPrefix(`${key}/`)));
    else out.push(key);
  }
  return out;
}

// ---- signed URLs ----------------------------------------------------------

/**
 * Signing key for storage URLs. Derived from AUTH_SECRET (already required for
 * sessions) with a label, so a storage signature can never be replayed as a
 * session token or vice versa.
 */
function signingKey(): Buffer {
  const secret = process.env.AUTH_SECRET;
  if (!secret) throw new Error("Missing required env var AUTH_SECRET");
  return createHmac("sha256", secret).update("bunny-storage-url-v1").digest();
}

/**
 * Content types are normalised before signing because browsers append
 * parameters (`; charset=utf-8`) that the signer never saw.
 */
export function normalizeContentType(value: string | null | undefined): string {
  return (value ?? "").split(";")[0].trim().toLowerCase();
}

function sign(method: "GET" | "PUT", key: string, expires: number, contentType: string): string {
  return createHmac("sha256", signingKey())
    .update(`${method}\n${key}\n${expires}\n${contentType}`)
    .digest("base64url");
}

export function verifySigned(
  method: "GET" | "PUT",
  key: string,
  expires: number,
  contentType: string,
  signature: string
): boolean {
  if (!Number.isFinite(expires) || expires * 1000 < Date.now()) return false;
  const expected = Buffer.from(sign(method, key, expires, contentType));
  const given = Buffer.from(signature);
  return expected.length === given.length && timingSafeEqual(expected, given);
}

/**
 * Absolute base for proxy URLs. Behind nginx the request origin is the server's
 * own loopback, so PUBLIC_ORIGIN is what makes these URLs usable by anyone but
 * the builder itself — including the storefront, which receives them over the
 * v1 API. Relative URLs are the local-dev fallback.
 */
function proxyBase(): string {
  return process.env.PUBLIC_ORIGIN?.trim().replace(/\/+$/, "") ?? "";
}

function proxyUrl(
  method: "GET" | "PUT",
  key: string,
  contentType: string,
  ttl: number
): string {
  const expires = Math.floor(Date.now() / 1000) + ttl;
  const sig = sign(method, key, expires, contentType);
  const qs = new URLSearchParams({ exp: String(expires), sig });
  return `${proxyBase()}/api/storage/${encodeKey(key)}?${qs}`;
}

/**
 * Bunny CDN token authentication — an expiring signed URL served from the edge.
 *
 * Only used when BUNNY_TOKEN_KEY is set, which requires token authentication to
 * be switched on for the pull zone. Reads then bypass this server entirely.
 */
function cdnTokenUrl(key: string, ttl: number): string | null {
  const tokenKey = process.env.BUNNY_TOKEN_KEY?.trim();
  const base = cdnBase();
  if (!tokenKey || !base) return null;
  const expires = Math.floor(Date.now() / 1000) + ttl;
  const path = `/${encodeKey(key)}`;
  const token = createHash("sha256")
    .update(tokenKey + path + expires)
    .digest("base64")
    .replace(/\n/g, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=/g, "");
  return `${base}${path}?token=${token}&expires=${expires}`;
}

/** Expiring read URL for one object. */
export async function presignGet(key: string, ttl = SIGNED_TTL): Promise<string> {
  return cdnTokenUrl(key, ttl) ?? proxyUrl("GET", key, "", ttl);
}

/**
 * Expiring upload URL for one object. The caller must PUT with exactly the
 * declared content type — it is part of the signature, matching how S3
 * presigned uploads behaved.
 */
export async function presignPut(
  key: string,
  contentType: string,
  ttl = SIGNED_TTL
): Promise<string> {
  return proxyUrl("PUT", key, normalizeContentType(contentType), ttl);
}
