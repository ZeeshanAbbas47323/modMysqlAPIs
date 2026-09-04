import { corsHeaders, preflight } from "@/lib/server/api/cors";
import {
  getObject,
  isSafeKey,
  isStorageConfigured,
  normalizeContentType,
  putObjectStream,
  verifySigned,
} from "@/lib/server/storage";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// Uploads and rendered sheets are far too large to buffer, so nothing here
// reads a whole body into memory — both directions are piped straight through.
export const maxDuration = 300;

// Signed proxy in front of Bunny Edge Storage.
//
// Bunny has no presigned URLs, so `presignGet` / `presignPut` sign a URL to
// this route instead. The signature covers method + key + expiry + content
// type; the storage access key never leaves the server, and an expired or
// tampered URL is rejected before Bunny is contacted at all.
//
// Requests carry no cookie and grant no ambient authority: possession of a
// valid, unexpired signature for one exact key is the whole permission model,
// exactly as it was with S3.

interface Ctx {
  params: { path: string[] };
}

/** Error body + CORS, never cached. */
function fail(
  message: string,
  status: number,
  cors: Record<string, string>
): Response {
  return new Response(JSON.stringify({ error: message }), {
    status,
    headers: {
      ...cors,
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    },
  });
}

function requestKey(ctx: Ctx): string {
  return ctx.params.path.map(decodeURIComponent).join("/");
}

export function OPTIONS(req: Request): Response {
  return preflight(req);
}

export async function GET(req: Request, ctx: Ctx): Promise<Response> {
  const cors = corsHeaders(req);
  if (!isStorageConfigured()) {
    return fail("File storage is not configured on this server.", 503, cors);
  }

  const key = requestKey(ctx);
  const url = new URL(req.url);
  const expires = Number(url.searchParams.get("exp"));
  const sig = url.searchParams.get("sig") ?? "";
  if (!isSafeKey(key) || !verifySigned("GET", key, expires, "", sig)) {
    return fail("This link is invalid or has expired.", 403, cors);
  }

  const upstream = await getObject(key);
  if (!upstream.ok || !upstream.body) {
    return fail("File not found.", upstream.status === 404 ? 404 : 502, cors);
  }

  const headers = new Headers(cors);
  headers.set(
    "Content-Type",
    upstream.headers.get("content-type") ?? "application/octet-stream"
  );
  const length = upstream.headers.get("content-length");
  if (length) headers.set("Content-Length", length);
  // The URL expires, so anything in between must not keep a copy; the browser
  // may cache it for the lifetime of the signature.
  headers.set("Cache-Control", `private, max-age=${Math.max(0, expires - Math.floor(Date.now() / 1000))}`);
  return new Response(upstream.body, { status: 200, headers });
}

export async function PUT(req: Request, ctx: Ctx): Promise<Response> {
  const cors = corsHeaders(req);
  if (!isStorageConfigured()) {
    return fail("File storage is not configured on this server.", 503, cors);
  }

  const key = requestKey(ctx);
  const url = new URL(req.url);
  const expires = Number(url.searchParams.get("exp"));
  const sig = url.searchParams.get("sig") ?? "";
  const contentType = normalizeContentType(req.headers.get("content-type"));
  if (!isSafeKey(key) || !verifySigned("PUT", key, expires, contentType, sig)) {
    // A content type that differs from the one the presign call declared lands
    // here too — the same failure S3 produced for a mismatched signed header.
    return fail("This upload link is invalid or has expired.", 403, cors);
  }
  if (!req.body) {
    return fail("Empty upload.", 400, cors);
  }

  const upstream = await putObjectStream(key, req.body, contentType);
  if (!upstream.ok) {
    return fail(`Upload failed (${upstream.status}).`, 502, cors);
  }
  return new Response(null, { status: 200, headers: cors });
}
