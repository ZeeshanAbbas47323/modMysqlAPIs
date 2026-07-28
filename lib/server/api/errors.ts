import { NextResponse } from "next/server";

// Uniform error envelope for every /api/v1 route. Route handlers throw
// ApiError (or let an unexpected error bubble) and the `handle` wrapper turns
// it into a consistent JSON body:
//
//   { "error": { "code": "not_found", "message": "…", "details": {…} } }
//
// Successful bodies are returned through `ok()` and are never cached, matching
// the no-store policy the existing routes already use (lib/server/http.ts).

export type ApiErrorCode =
  | "bad_request"
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "conflict"
  | "gone"
  | "payload_too_large"
  | "unprocessable"
  | "rate_limited"
  | "not_configured"
  | "internal";

const STATUS: Record<ApiErrorCode, number> = {
  bad_request: 400,
  unauthorized: 401,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  gone: 410,
  payload_too_large: 413,
  unprocessable: 422,
  rate_limited: 429,
  not_configured: 503,
  internal: 500,
};

export class ApiError extends Error {
  constructor(
    public readonly code: ApiErrorCode,
    message: string,
    public readonly details?: unknown,
    /** Extra response headers, e.g. Retry-After on a rate limit. */
    public readonly headers?: Record<string, string>
  ) {
    super(message);
    this.name = "ApiError";
  }

  get status(): number {
    return STATUS[this.code];
  }
}

const NO_STORE = "no-store, no-cache, must-revalidate";

/** Success envelope. Always no-store, mirroring lib/server/http.ts. */
export function ok<T>(
  data: T,
  status = 200,
  headers: Record<string, string> = {}
): NextResponse {
  return NextResponse.json(data, {
    status,
    headers: { "Cache-Control": NO_STORE, ...headers },
  });
}

export function errorResponse(err: unknown): NextResponse {
  if (err instanceof ApiError) {
    return NextResponse.json(
      {
        error: {
          code: err.code,
          message: err.message,
          ...(err.details !== undefined ? { details: err.details } : {}),
        },
      },
      {
        status: err.status,
        headers: { "Cache-Control": NO_STORE, ...(err.headers ?? {}) },
      }
    );
  }

  // Never leak internals to the caller; the operator still gets the stack.
  console.error("[api/v1] unhandled error:", err);
  return NextResponse.json(
    { error: { code: "internal", message: "Unexpected server error." } },
    { status: 500, headers: { "Cache-Control": NO_STORE } }
  );
}

/**
 * Wrap a route handler so thrown ApiErrors become proper responses. Use as:
 *   export const GET = handle(async (req) => ok({ … }));
 */
export function handle<Ctx>(
  fn: (req: Request, ctx: Ctx) => Promise<NextResponse>
): (req: Request, ctx: Ctx) => Promise<NextResponse> {
  return async (req, ctx) => {
    try {
      return await fn(req, ctx);
    } catch (err) {
      return errorResponse(err);
    }
  };
}
