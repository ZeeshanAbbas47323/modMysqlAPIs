# AWS S3 setup — Gang Sheet Builder

> **Superseded — kept only as a record of the old setup.** Storage is now Bunny
> Edge Storage; see [BUNNY-SETUP.md](./BUNNY-SETUP.md). The `AWS_*` and `R2_*`
> env vars are no longer read by any code.
>
> Much of the model below no longer applies: Bunny has no presigned URLs, so
> uploads and downloads pass through the app's signed `/api/storage` proxy, and
> there is no bucket-side CORS policy to configure.

Everything the builder stores as bytes lives in one private S3 bucket: uploaded
designs, and the rendered print files attached to each order.

**The single most common integration failure is a missing CORS rule.** The
browser uploads directly to S3, so the bucket must permit `PUT` from the origin
the builder is served from. Section 3 is not optional.

---

## Why the browser uploads directly

A 22.5" × 300" sheet at 300 DPI is roughly 6750 × 90000 pixels — hundreds of
megabytes. Routing that through the Next.js server would mean buffering it in
application memory and paying for the bandwidth twice.

Instead the app issues a **presigned URL** and the browser `PUT`s the bytes
straight to S3:

```
Browser ──1. POST /assets/presign──► App server ──(signs a URL, no bytes)
Browser ◄─2. { url, s3Key }─────────
Browser ──3. PUT <bytes>────────────────────────────────► S3
Browser ──4. POST /assets (metadata only)─► App server ──► MySQL
```

The app server never touches image data. That is also why S3 — not the app —
enforces CORS on step 3.

---

## 1. Create the bucket

```bash
export AWS_REGION=us-east-1
export BUCKET=gangsheet-storage-modfirst

aws s3api create-bucket \
  --bucket "$BUCKET" \
  --region "$AWS_REGION"
# Outside us-east-1 you must also pass:
#   --create-bucket-configuration LocationConstraint="$AWS_REGION"
```

### Keep it private

Objects are **never** public. Every read goes through a short-lived presigned
GET. Block public access explicitly:

```bash
aws s3api put-public-access-block \
  --bucket "$BUCKET" \
  --public-access-block-configuration \
    "BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true"
```

### Encryption + versioning (recommended)

```bash
aws s3api put-bucket-encryption --bucket "$BUCKET" \
  --server-side-encryption-configuration \
    '{"Rules":[{"ApplyServerSideEncryptionByDefault":{"SSEAlgorithm":"AES256"}}]}'

# Versioning protects print files from an accidental overwrite before production.
aws s3api put-bucket-versioning --bucket "$BUCKET" \
  --versioning-configuration Status=Enabled
```

---

## 2. Object layout

The builder writes to three prefixes. Nothing else in the bucket is touched.

| Prefix | Contents | Written by |
|---|---|---|
| `users/{userId}/…` | signed-in account's gallery images | `/api/assets/presign` |
| `exports/{userId}/{orderId}/…` | standalone-export files | `/api/exports/presign` |
| `gang-sheets/{sessionId}/assets/{assetId}` | designs uploaded in an API session | `/api/v1/.../assets/presign` |
| `gang-sheets/{sessionId}/orders/{orderId}/…` | rendered print files for a cart item | `/api/v1/.../artifacts/presign` |

Keys are always derived server-side from the caller's own session or user id and
validated on the way back in, so one session can never write into another's
prefix.

---

## 3. CORS — required

Without this, uploads fail in the browser with an opaque
`TypeError: Failed to fetch` and no HTTP status. The builder turns that into a
message naming the blocked origin.

Create `s3-cors.json`:

```json
[
  {
    "AllowedOrigins": [
      "https://builder.modfirst.com",
      "http://localhost:3000"
    ],
    "AllowedMethods": ["GET", "PUT"],
    "AllowedHeaders": ["*"],
    "ExposeHeaders": ["ETag"],
    "MaxAgeSeconds": 3000
  }
]
```

```bash
aws s3api put-bucket-cors --bucket "$BUCKET" --cors-configuration file://s3-cors.json
```

### Getting `AllowedOrigins` right

> **It is the origin of the page issuing the `PUT` — the BUILDER's origin, not
> modfirst.com's.**

When the builder runs inside an iframe on modfirst.com, the upload is still made
by the builder's own document, so the browser sends
`Origin: https://builder.modfirst.com`. Adding `https://modfirst.com` instead is
the usual mistake and changes nothing.

Include every origin the builder is served from:

| Environment | Entry |
|---|---|
| Production | `https://builder.modfirst.com` |
| Staging | `https://builder-staging.modfirst.com` |
| Local dev | `http://localhost:3000` |

Scheme, host and port must match exactly — no trailing slash, no wildcards
(`https://*.modfirst.com` is not valid in an S3 CORS rule).

### Why `GET` as well as `PUT`

`PUT` covers uploads. `GET` is needed because the builder re-fetches stored
images through presigned URLs to draw them on the canvas, and a canvas that
loads a cross-origin image without CORS becomes "tainted" — `toBlob()` then
throws and export breaks.

### Verify

```bash
aws s3api get-bucket-cors --bucket "$BUCKET"
```

Or simulate the browser's preflight against a presigned URL:

```bash
curl -s -i -X OPTIONS "<presigned-put-url>" \
  -H "Origin: https://builder.modfirst.com" \
  -H "Access-Control-Request-Method: PUT" | grep -i "access-control-allow"
```

A response with `Access-Control-Allow-Origin` echoing your origin means it is
configured. No such header means the rule is missing or does not match.

---

## 4. IAM

### Least-privilege policy

The application needs exactly five actions, scoped to the one bucket:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "ObjectAccess",
      "Effect": "Allow",
      "Action": [
        "s3:GetObject",
        "s3:PutObject",
        "s3:DeleteObject"
      ],
      "Resource": "arn:aws:s3:::gangsheet-storage-modfirst/*"
    },
    {
      "Sid": "ListForOrderVerification",
      "Effect": "Allow",
      "Action": "s3:ListBucket",
      "Resource": "arn:aws:s3:::gangsheet-storage-modfirst"
    }
  ]
}
```

`s3:ListBucket` is genuinely required: `/finalize` lists the order prefix to
confirm the print files actually landed before writing a cart item. Without it,
every Add to Cart fails with *"Could not verify the uploaded print files."*

`s3:GetBucketCORS` / `s3:PutBucketCORS` are **not** in this policy — CORS should
be managed by an administrator, not by the running application.

```bash
aws iam create-policy \
  --policy-name GangSheetBuilderS3 \
  --policy-document file://iam-policy.json
```

### Credentials

Two supported options, in order of preference:

**A. Instance role (recommended for EC2/ECS).** Attach the policy to the
instance profile and set **no** access keys. `lib/server/s3.ts` uses the default
AWS provider chain, which picks the role up automatically:

```bash
AWS_REGION=us-east-1
AWS_BUCKET_NAME=gangsheet-storage-modfirst
# AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY intentionally unset
```

**B. IAM user access keys** (local development, or hosts without a role):

```bash
aws iam create-user --user-name mod-storage-user
aws iam attach-user-policy --user-name mod-storage-user \
  --policy-arn arn:aws:iam::<account-id>:policy/GangSheetBuilderS3
aws iam create-access-key --user-name mod-storage-user
```

```bash
AWS_REGION=us-east-1
AWS_BUCKET_NAME=gangsheet-storage-modfirst
AWS_ACCESS_KEY_ID=AKIA...
AWS_SECRET_ACCESS_KEY=...
```

`.env` is gitignored. Never commit keys; rotate them if one is ever exposed.

---

## 5. Presigned URL lifetime

```bash
# S3_PRESIGN_TTL=900   # seconds; default 900 (15 minutes)
```

The default suits both directions: long enough for a shopper on a slow
connection to upload a large sheet, short enough that a leaked URL expires
quickly.

**Do not persist a presigned URL.** They are minted fresh on every read. When
production needs the print files, re-read the cart item
(`GET /api/v1/gang-sheet/cart-items/{orderId}`) and use the URLs from that
response.

If uploads of very large sheets time out on slow connections, raise it to `3600`
rather than making URLs long-lived by default.

---

## 6. Lifecycle rules (optional, recommended)

Abandoned sessions leave orphaned design uploads. Orders should be kept.

```json
{
  "Rules": [
    {
      "ID": "expire-abandoned-session-assets",
      "Status": "Enabled",
      "Filter": { "Prefix": "gang-sheets/" },
      "Expiration": { "Days": 30 }
    },
    {
      "ID": "abort-incomplete-uploads",
      "Status": "Enabled",
      "Filter": { "Prefix": "" },
      "AbortIncompleteMultipartUpload": { "DaysAfterInitiation": 7 }
    }
  ]
}
```

```bash
aws s3api put-bucket-lifecycle-configuration \
  --bucket "$BUCKET" --lifecycle-configuration file://s3-lifecycle.json
```

> **Read this before enabling the first rule.** `gang-sheets/` holds *both*
> session assets and finalized order files. A blanket 30-day expiry would delete
> print files for orders that have not yet been produced. Either narrow the
> filter, or keep the retention window comfortably longer than your fulfilment
> window:
>
> ```json
> "Filter": { "Prefix": "gang-sheets/" },
> "Expiration": { "Days": 365 }
> ```
>
> A precise rule is not expressible with a single prefix because session id sits
> above the `assets/` and `orders/` split. If you need aggressive cleanup of
> assets only, tag objects at upload time and filter by tag instead.

Pair this with the database cleanup in
[`INTEGRATION-modfirst.md`](./INTEGRATION-modfirst.md#housekeeping):

```sql
DELETE FROM gang_sheet_sessions
 WHERE status IN ('draft', 'abandoned') AND expires_at < NOW();
```

---

## 7. Verification checklist

Run these after setup. Each maps to a specific failure mode.

```bash
# 1. Bucket reachable with the app's credentials
aws s3 ls "s3://$BUCKET" --max-items 1

# 2. The app agrees it is configured
curl -s http://localhost:3000/api/health/db
# expects: {"dbConfigured":true,"s3Configured":true,"db":true}

# 3. Presign works (open a session first — see INTEGRATION-modfirst.md)
curl -s -X POST "http://localhost:3000/api/v1/gang-sheet/sessions/$ID/assets/presign" \
  -H "X-Gang-Sheet-Token: $TOKEN" -H 'Content-Type: application/json' \
  -d '{"assetId":"probe","contentType":"image/png"}'

# 4. CORS preflight succeeds from the builder's origin
curl -s -i -X OPTIONS "<url from step 3>" \
  -H "Origin: http://localhost:3000" \
  -H "Access-Control-Request-Method: PUT" | grep -i access-control-allow-origin
```

Finally, complete one real **Add to Cart** in the browser. It exercises presign,
a browser-origin `PUT`, `ListBucket` verification, and a presigned `GET` in one
pass — if that succeeds, the bucket is correctly configured.

---

## Failure reference

| Symptom | Cause | Fix |
|---|---|---|
| `TypeError: Failed to fetch` on upload; no status | CORS rule missing or origin mismatch | Add the **builder's** origin to `AllowedOrigins` (§3) |
| "Could not verify the uploaded print files" at Add to Cart | `s3:ListBucket` not granted | Add the `ListForOrderVerification` statement (§4) |
| `403 SignatureDoesNotMatch` on `PUT` | `Content-Type` sent differs from the one presigned | Send exactly the `requiredHeaders` from the presign response |
| `AccessDenied` on `PutObject` | Policy resource missing the `/*` suffix | Resource must be `arn:aws:s3:::<bucket>/*` |
| Images fail to render, export throws | `GET` missing from `AllowedMethods` | Canvas is tainted by a non-CORS image; add `GET` (§3) |
| `403` on a link that worked earlier | Presigned URL expired | Re-read the cart item for fresh URLs (§5) |
| `Missing required env var AWS_BUCKET_NAME` | Env not loaded | Set `AWS_BUCKET_NAME` + `AWS_REGION` and restart |
| `NoSuchBucket` | Wrong region | `AWS_REGION` must match where the bucket was created |
