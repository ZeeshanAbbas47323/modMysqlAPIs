# Bunny Edge Storage setup

Object storage for gallery assets and exported gang sheets, on
[Bunny](https://bunny.net) Edge Storage + a Pull Zone for delivery.

Everything goes through one module: [`lib/server/storage.ts`](../lib/server/storage.ts).

## What changed from S3/R2 — read this first

Bunny is **not** S3-compatible. It is a plain HTTP API with an `AccessKey`
header, and it has **no presigned URLs and no server-side copy**. Three
consequences shape the deployment:

1. **Uploads pass through this server.** `presignPut` returns an HMAC-signed URL
   pointing at `/api/storage/...`, which streams the body on to Bunny. The
   browser contract is unchanged — still a plain `PUT` to an expiring URL — but
   the bytes now cross the app server, so **nginx limits matter** (see below).
2. **Downloads pass through this server too**, unless Bunny CDN token
   authentication is switched on (last section).
3. **Bucket CORS no longer exists.** Uploads go to our own origin, so the
   allowlist that matters is `ALLOWED_ORIGINS`, not a storage-side CORS policy.

The storage access key never reaches the browser.

## 1. Storage Zone

Bunny dashboard → **Storage** → Add Storage Zone.

- Note the **region**. The default (Falkenstein, DE) uses
  `https://storage.bunnycdn.com`; every other region has a prefix such as
  `ny.` or `sg.`, set via `BUNNY_STORAGE_REGION`.
- **FTP & API Access → Password** is the value for `BUNNY_STORAGE_ACCESS_KEY`.
  It grants full read/write to the zone — server-side only, never shipped to a
  client.

## 2. Pull Zone

Storage → the zone → **Connected Pull Zones** → connect or create one, and
point a custom hostname at it (ours is `storage.modfirst.com`). That hostname is
`BUNNY_CDN_URL`.

> A pull zone is **public by default** — anything in the storage zone is
> readable by anyone who knows the path. Leave `BUNNY_TOKEN_KEY` unset (the
> default) and reads are served through this app's signed proxy instead, so the
> public path is never handed out. If you would rather serve from the edge, turn
> on token authentication first — see the last section.

## 3. Environment

```bash
BUNNY_STORAGE_ZONE=modfirst-storage
BUNNY_STORAGE_ACCESS_KEY=<FTP & API Access password>
BUNNY_CDN_URL=https://storage.modfirst.com
# only for non-default regions: ny, la, sg, syd, uk, se, br, jh
# BUNNY_STORAGE_REGION=
# STORAGE_URL_TTL=900
```

Two existing vars now carry extra weight:

- **`AUTH_SECRET`** also signs storage URLs. It was already required for
  sessions. Rotating it invalidates in-flight upload/download links, which
  expire within 15 minutes anyway.
- **`PUBLIC_ORIGIN`** is what makes signed URLs absolute. Without it they are
  returned relative — fine for the builder itself, broken for the storefront,
  which receives them over the v1 API. **Set it in production.**

`BUNNY_STORAGE_ENDPOINT` is deliberately ignored unless it is a real
`storage.bunnycdn.com` host. A `*.b-cdn.net` value is the CDN pull zone; it
serves reads but rejects the storage API, which would otherwise turn every
upload into an opaque 401.

## 4. nginx

Uploads now traverse the proxy, so its limits are on the critical path:

```nginx
location /api/storage/ {
    proxy_pass http://127.0.0.1:3000;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto $scheme;

    # A 300 DPI sheet can exceed 200 MB. 0 = no limit.
    client_max_body_size 0;
    # Stream to the app instead of spooling the whole upload to disk first.
    proxy_request_buffering off;
    proxy_buffering off;
    proxy_read_timeout 600s;
    proxy_send_timeout 600s;
}
```

Without `proxy_request_buffering off`, nginx writes the entire upload to a temp
file before the app sees a single byte — which shows up as a long stall with no
progress, then a burst.

## 5. Verify

```bash
curl -s http://localhost:3000/api/health/db
```

`"storageConfigured": true` means the env is wired. End-to-end, upload an image
in the builder and confirm the object appears under the storage zone's file
browser.

## Serving reads from the CDN (optional)

By default reads are proxied, which costs this server's bandwidth. To serve them
from Bunny's edge instead:

1. Pull Zone → **Security** → enable **Token Authentication**, and copy the key.
2. Set `BUNNY_TOKEN_KEY` to it.

`presignGet` then returns edge URLs signed with Bunny's own token scheme, and
requests stop touching this server.

**Before switching it on:** exported sheets are drawn onto a `<canvas>`, and a
cross-origin image without CORS headers taints the canvas and breaks export. Add
`Access-Control-Allow-Origin` for the builder's origin under the pull zone's
headers settings first, and re-test an export end to end.

## Migrating objects in from S3 or R2

Keys are preserved, so nothing in the database needs rewriting. Bunny Storage
speaks FTP, which `rclone` can drive:

```bash
rclone config create bunny ftp host=storage.bunnycdn.com \
  user=modfirst-storage pass=<access key> tls=true
rclone copy r2remote:old-bucket bunny: --progress
```

Verify the object count matches before removing the old bucket.
