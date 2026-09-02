# Cloudflare R2 setup

Object storage for gallery assets and exported gang sheets. R2 replaced S3
because egress is free — an exported sheet is hundreds of megabytes, and on S3
the download bandwidth was the dominant cost.

R2 speaks the S3 API, so the code still uses `@aws-sdk/client-s3`; it is simply
pointed at the R2 endpoint. Everything goes through one module:
[`lib/server/s3.ts`](../lib/server/s3.ts).

## 1. Bucket + API token

Cloudflare dashboard → R2:

1. Create a bucket (ours is `modfirst`).
2. **Manage R2 API Tokens** → *Create API token* → **Object Read & Write**,
   scoped to that bucket. Copy the Access Key ID and Secret — the secret is
   shown once.

## 2. Environment

```bash
R2_ACCOUNT_ID=<32-char account id>
R2_BUCKET_NAME=modfirst
R2_ACCESS_KEY_ID=<from the API token>
R2_SECRET_ACCESS_KEY=<from the API token>
# optional
R2_PUBLIC_URL=https://pub-xxxxxxxx.r2.dev
# S3_PRESIGN_TTL=900
```

**The endpoint is derived from `R2_ACCOUNT_ID`:**
`https://<account id>.r2.cloudflarestorage.com`

Do not set `R2_ENDPOINT` to a `pub-*.r2.dev` address. That is the public read
URL and cannot accept signed requests — the code ignores such a value and
derives the real endpoint instead. `R2_PUBLIC_URL` is where the `pub-*.r2.dev`
address belongs; it is only recorded in metadata, since the bucket stays
private and every read uses a fresh presigned URL.

Legacy `AWS_*` vars still work as a fallback (default provider chain, real S3)
so a half-migrated deployment keeps running. Delete them once every object
lives in R2.

## 3. CORS

The browser uploads straight to storage with presigned PUTs, so the bucket needs
CORS. R2 → the bucket → **Settings** → *CORS policy*:

```json
[
  {
    "AllowedOrigins": ["https://YOUR_APP_DOMAIN", "http://localhost:3000", "http://127.0.0.1:3000"],
    "AllowedMethods": ["GET", "PUT", "HEAD"],
    "AllowedHeaders": ["*"],
    "ExposeHeaders": ["ETag"],
    "MaxAgeSeconds": 3000
  }
]
```

Without this, uploads fail in the browser with an opaque CORS error while
server-side calls keep working — a confusing combination, so set it first.

## 4. Verify

```bash
curl -s http://localhost:3000/api/health/db
```

`"s3Configured": true` means the env is wired. For an end-to-end check, upload
an image in the builder and confirm the object appears in the bucket.

## Migrating existing S3 objects

[`rclone`](https://rclone.org) copies between the two directly, keeping keys
identical — so nothing in the database needs rewriting:

```bash
rclone copy s3remote:OLD_BUCKET r2remote:modfirst --progress
```

Run it once with both backends configured, verify object counts match, then
remove the `AWS_*` env vars.

## Notes on R2 vs S3 behaviour

- **Checksums.** Recent AWS SDK versions send CRC checksum headers by default,
  which R2 rejects on presigned browser uploads. The client sets
  `requestChecksumCalculation: "WHEN_REQUIRED"` to avoid this.
- **`CopySource`.** Each path segment is encoded separately so the `/`
  separators survive; R2 is stricter than S3 here.
- **Path style.** `forcePathStyle: true`, matching Cloudflare's own examples.
- **No regions.** `region: "auto"`.
