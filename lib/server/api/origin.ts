/**
 * The PUBLIC origin of this deployment.
 *
 * `new URL(req.url).origin` is wrong behind a reverse proxy. nginx forwards to
 * 127.0.0.1:3000, so Next sees `http://localhost:3000` and any URL built from it
 * points at the server's own loopback — useless to a browser. That is exactly
 * how an admin "Edit" link ended up as https://localhost:3000/builder?...
 *
 * Order of preference:
 *   1. PUBLIC_ORIGIN         — explicit, wins always
 *   2. X-Forwarded-Proto/Host — what nginx actually sets
 *   3. Host header
 *   4. req.url               — direct hits with no proxy (local dev)
 */
export function publicOrigin(req: Request): string {
  const explicit = process.env.PUBLIC_ORIGIN?.trim().replace(/\/$/, "");
  if (explicit) return explicit;

  const headers = req.headers;
  // X-Forwarded-* may carry a comma-separated chain; the left-most entry is the
  // original client-facing value.
  const first = (value: string | null) =>
    value ? value.split(",")[0].trim() : null;

  const host =
    first(headers.get("x-forwarded-host")) ?? first(headers.get("host"));

  if (host) {
    const proto =
      first(headers.get("x-forwarded-proto")) ??
      // A forwarded host with no protocol hint is almost always TLS-terminated
      // upstream; guess https unless it is plainly a local address.
      (/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host) ? "http" : "https");
    return `${proto}://${host}`;
  }

  return new URL(req.url).origin;
}
