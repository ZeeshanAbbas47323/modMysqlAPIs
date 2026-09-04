import { NextResponse } from "next/server";

// CORS for the /api/v1 surface and the signed /api/storage proxy. The builder is embedded in an iframe on
// modfirst.com, so same-origin XHR covers the normal path — but a store-side
// server or a staging front-end may still call the API cross-origin.
//
// The allowlist is explicit; there is no wildcard, because these routes accept
// credentials (the gs_session cookie) and `Access-Control-Allow-Origin: *` is
// invalid together with `Allow-Credentials: true`.

/** Origins permitted to call the API and to embed the builder. */
export function allowedOrigins(): string[] {
  return (process.env.ALLOWED_ORIGINS ?? "")
    .split(",")
    .map((o) => o.trim().replace(/\/$/, ""))
    .filter(Boolean);
}

export function isOriginAllowed(origin: string | null): boolean {
  if (!origin) return false;
  return allowedOrigins().includes(origin.replace(/\/$/, ""));
}

/** CORS headers for a request, or {} when the origin is not allowlisted. */
export function corsHeaders(req: Request): Record<string, string> {
  const origin = req.headers.get("origin");
  if (!isOriginAllowed(origin)) return {};
  return {
    "Access-Control-Allow-Origin": origin as string,
    "Access-Control-Allow-Credentials": "true",
    "Access-Control-Allow-Methods": "GET,POST,PUT,PATCH,DELETE,OPTIONS",
    "Access-Control-Allow-Headers":
      "Content-Type, Authorization, X-Gang-Sheet-Token, X-Session-Revision",
    "Access-Control-Expose-Headers": "X-Session-Revision",
    "Access-Control-Max-Age": "600",
    Vary: "Origin",
  };
}

/** Shared preflight handler — re-exported as OPTIONS by each route. */
export function preflight(req: Request): NextResponse {
  return new NextResponse(null, { status: 204, headers: corsHeaders(req) });
}
