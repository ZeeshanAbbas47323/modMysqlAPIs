# Gang Sheet Builder API v1

REST API around the existing Gang Sheet Builder. Base path: `/api/v1/gang-sheet`.

Machine-readable spec: [`/api/v1/openapi.json`](/api/v1/openapi.json) ·
Browsable reference: [`/api-docs`](/api-docs)

---

## Design principle

**No calculation was rewritten.** Every number this API returns is produced by
the builder's own modules, called unchanged:

| Concern | Module | Called by |
|---|---|---|
| Layout / nesting | `lib/nesting/engine.ts` (`runNest`, `requiredSheetHeight`) | `POST /layout` |
| Geometry, bounds | `lib/units.ts` (`elementAABB`, `findFreePlacement`) | element + preview routes |
| Sheet utilisation | `lib/sheetStats.ts` (`sheetStats`, `projectTotals`) | stats on every read |
| Pricing | `lib/presets.ts` (`calculatePrice`, `normalizeHeight`) | `GET/POST /pricing`, `/finalize` |
| Pre-flight checks | `lib/export/quality.ts` (`runQualityChecks`) | `/validate`, `/finalize` |

The bridge lives in one file — [`lib/server/api/calc.ts`](../lib/server/api/calc.ts) —
which only adapts shapes and composes results. If a number looks wrong, the fix
belongs in the module above, never in the bridge or a route.

**Rasterisation stays in the browser.** `lib/export/{render,png,pdf}.ts` need a
canvas, so the builder renders PNG/PDF exactly as it always has, uploads the
files straight to S3 with a presigned URL, and passes the keys to `/finalize`.

---

## Authentication

Three mechanisms, each for a different caller:

| Scheme | Header | Used by |
|---|---|---|
| Session token | `X-Gang-Sheet-Token: <token>` (or `Authorization: Bearer <token>`) | the builder in the browser |
| Builder cookie | `gs_session` (existing sign-in) | a signed-in user reaching their own session |
| Store API key | `Authorization: Bearer <STORE_API_KEY>` | modfirst.com server-to-server |

The session token is returned **once** by `POST /sessions`. An unauthorised
request to a session returns `404`, not `403`, so session ids cannot be probed.

`/cart-items/{orderId}` is reachable **only** with the store API key — it
returns the price the shop will charge, so it must never be callable from a
shopper's browser.

---

## Conventions

- All bodies are JSON. All responses set `Cache-Control: no-store`.
- Lengths are **inches**. `x`/`y` are the element **centre**. Rotation is degrees clockwise.
- Money is returned both as a decimal (`unitPrice`) and in **cents** (`unitPriceCents`) — use cents in the cart.
- Writes return `X-Session-Revision`. Pass it back as `expectedRevision` to get conflict detection; omit for last-write-wins.

### Error envelope

```json
{ "error": { "code": "conflict", "message": "This gang sheet changed in another tab or window. Reload before saving again.", "details": {} } }
```

| Code | HTTP | Meaning |
|---|---|---|
| `bad_request` | 400 | Malformed body or parameter |
| `unauthorized` | 401 | Bad handoff token or store API key |
| `forbidden` | 403 | Storage key outside the caller's own prefix |
| `not_found` | 404 | No such session/sheet/element — or not authorised |
| `conflict` | 409 | Stale revision, or session already finalized |
| `gone` | 410 | Session expired or abandoned |
| `payload_too_large` | 413 | Over a documented limit |
| `unprocessable` | 422 | Valid JSON, but rejected by a business rule |
| `rate_limited` | 429 | Bucket empty; see `Retry-After` |
| `not_configured` | 503 | Server missing DB / S3 / secret |

### Limits

| Limit | Value |
|---|---|
| Sheets per session | 60 |
| Elements per sheet | 2 000 |
| Assets per session | 500 |
| State document | 8 MB |
| Artifacts per order | 60 |
| Session TTL | 14 days (extended on every write) |

### Rate limits

Token bucket per client IP + route group, refilling over 60 s:
`createSession` 20 · `mutate` 240 · `read` 600 · `compute` 60 · `finalize` 30.

> **Scope:** the buckets are per Node process. Behind multiple instances the
> effective limit is N × these values. It is an abuse brake, not a billing
> control — for a hard global limit use Redis or enforce at the load balancer.

### Idempotency

| Endpoint | Behaviour |
|---|---|
| `POST /finalize` | **Idempotent on `orderId`** — replaying returns the existing item with `200`. A DB unique index makes this race-safe. |
| `POST /assets` | Upsert on `assetId` — re-registering updates rather than duplicating. |
| `POST /assets/presign` | Same `assetId` → same key, so a retried upload overwrites. |
| `DELETE` (any) | Deleting something already gone returns `200`. |
| `PATCH` with `expectedRevision` | Replaying returns `409` instead of applying twice. |
| `POST /sessions` | **Not** idempotent — each call opens a distinct build, by design. |

---

## Endpoints

### Catalogue

#### `GET /api/v1/gang-sheet/products`

Sheet sizes, DPI options and quantity tiers. Public, no auth.

<details><summary>Response 200</summary>

```json
{
  "product": {
    "id": "dtf-gang-sheet",
    "name": "DTF Gang Sheet",
    "currency": "USD",
    "widthIn": 22.5,
    "minHeightIn": 24,
    "maxHeightIn": 300,
    "heightStepIn": 12
  },
  "sizes": [
    { "id": "gang-sheet-22.5x24", "widthIn": 22.5, "heightIn": 24, "label": "22.5\" × 24\"", "areaSqIn": 540, "unitPrice": 7.56, "unitPriceCents": 756 },
    { "id": "gang-sheet-22.5x36", "widthIn": 22.5, "heightIn": 36, "label": "22.5\" × 36\"", "areaSqIn": 810, "unitPrice": 11.34, "unitPriceCents": 1134 }
  ],
  "dpiOptions": [150, 300],
  "exportDpiOptions": [150, 300, 600],
  "formats": ["png", "pdf"],
  "quantityTiers": [
    { "minQty": 25, "discount": 0.15, "label": "15% off 25+ copies" },
    { "minQty": 10, "discount": 0.1,  "label": "10% off 10+ copies" },
    { "minQty": 5,  "discount": 0.05, "label": "5% off 5+ copies" }
  ],
  "printGuides": { "bleedIn": 0.125, "safeZoneIn": 0.25 }
}
```
</details>

---

### Sessions

#### `POST /api/v1/gang-sheet/sessions`

Open a build. First call in the flow.

```json
{
  "handoffToken": "eyJjdXN0b21lcklkIjoi...abc.9f2c1e...",
  "name": "Spring Tees",
  "quantity": 1
}
```

**Response 201**

```json
{
  "session": {
    "id": "8f14e45f-ceea-467a-9c1b-2b1f2e0d4a77",
    "status": "draft",
    "revision": 0,
    "quantity": 1,
    "name": "Spring Tees",
    "sheets": [{ "id": "a3f19c02", "name": "Sheet 1", "config": { "widthIn": 22.5, "heightIn": 36, "dpi": 300, "background": null, "showBleed": false, "showSafeZone": false, "snapToGrid": false, "snapToEdges": true, "gridSizeIn": 0.5 }, "elements": [] }],
    "assets": [],
    "expiresAt": "2026-08-10T09:14:00.000Z"
  },
  "token": "b3JkZXJfdG9rZW5fZXhhbXBsZV92YWx1ZQ",
  "builderUrl": "https://builder.modfirst.com/builder?session=8f14e45f-...&token=b3JkZXJfdG9rZW5f...",
  "reference": null,
  "expiresAt": "2026-08-10T09:14:00.000Z"
}
```

> `token` is shown once and stored only as a SHA-256 hash. Losing it means the
> session is only reachable via the owning account's `gs_session` cookie.

#### `GET /api/v1/gang-sheet/sessions/{id}[?derived=1]`

Current state. `?derived=1` adds `stats`, `pricing` and `validation`.

#### `PATCH /api/v1/gang-sheet/sessions/{id}`

Wholesale state replace — what autosave calls.

```json
{
  "sheets": [ /* full Sheet[] */ ],
  "assets": [ { "id": "img_7fa2", "name": "logo.png", "s3Key": "gang-sheets/8f14e45f-.../assets/img_7fa2", "mimeType": "image/png", "naturalWidth": 2400, "naturalHeight": 1200, "sizeBytes": 184320, "dpi": 300 } ],
  "quantity": 4,
  "expectedRevision": 12
}
```

`409` if the stored revision has moved on.

#### `DELETE /api/v1/gang-sheet/sessions/{id}`

Abandon (soft delete). Idempotent.

---

### Assets — two-step upload

#### `POST /api/v1/gang-sheet/sessions/{id}/assets/presign`

```json
{ "assetId": "img_7fa2", "contentType": "image/png", "sizeBytes": 184320 }
```

```json
{
  "assetId": "img_7fa2",
  "s3Key": "gang-sheets/8f14e45f-.../assets/img_7fa2",
  "url": "https://bucket.s3.us-east-1.amazonaws.com/...&X-Amz-Signature=...",
  "expiresIn": 900,
  "requiredHeaders": { "Content-Type": "image/png" }
}
```

Then `PUT` the bytes to `url` with exactly that `Content-Type` — S3 rejects a
signature mismatch. Accepted types: PNG, JPEG, WebP, GIF, SVG, AVIF.

#### `POST /api/v1/gang-sheet/sessions/{id}/assets`

Register the upload. Upsert on `id`.

#### `GET|PATCH|DELETE /api/v1/gang-sheet/sessions/{id}/assets/{assetId}`

`DELETE` also removes every element that placed the asset — mirroring the
store's `removeAsset()`, so no element is left pointing at a missing image.

---

### Sheets

| Method | Path | Notes |
|---|---|---|
| `GET` | `/sessions/{id}/sheets` | With per-sheet utilisation stats |
| `POST` | `/sessions/{id}/sheets` | Inherits the current global config |
| `GET` | `/sessions/{id}/sheets/{sheetId}` | |
| `PATCH` | `/sessions/{id}/sheets/{sheetId}` | See the global/per-sheet split below |
| `DELETE` | `/sessions/{id}/sheets/{sheetId}` | `422` on the last remaining sheet |

**Config split** — the same one `setSheet()` makes in the store:
`heightIn` applies to the addressed sheet only; `dpi`, `background`,
`showBleed`, `showSafeZone`, `snapToGrid`, `snapToEdges` and `gridSizeIn`
are global and propagate to **every** sheet. `widthIn` is always pinned to the
22.5" roll and cannot be set. Heights are snapped by `normalizeHeight()`.

```json
{ "name": "Front prints", "config": { "heightIn": 48, "dpi": 300 } }
```

---

### Elements

#### `POST /sessions/{id}/sheets/{sheetId}/elements`

Place N copies of an upload:

```json
{ "assetId": "img_7fa2", "widthIn": 4, "heightIn": 2, "quantity": 12 }
```

Positions come from `findFreePlacement()`, so copies tile into open space
instead of stacking. Or place pre-built elements:

```json
{ "elements": [ { "id": "el_001", "type": "text", "text": "MODFIRST", "x": 11.25, "y": 6, "widthIn": 8, "heightIn": 1.4, "fontFamily": "Inter", "fontSize": 96, "fontWeight": 700, "color": "#111111", "rotation": 0, "flipX": false, "flipY": false, "opacity": 1, "locked": false, "visible": true } ] }
```

#### `PATCH /sessions/{id}/sheets/{sheetId}/elements/{elementId}`

Update size, rotation, position, quantity or any text property. The patch is
merged onto the stored element then re-validated **in full**, so a partial
update can never produce an element a full write would have rejected.
`id` and `type` are immutable.

```json
{ "widthIn": 6, "heightIn": 3, "rotation": 90, "x": 8.25, "y": 12.5 }
```

#### `DELETE /sessions/{id}/sheets/{sheetId}/elements/{elementId}` — idempotent.

---

### Compute

#### `POST /sessions/{id}/layout` — re-run auto-nest

```json
{
  "sheetId": "a3f19c02",
  "apply": true,
  "options": { "mode": "compact", "optimization": "balanced", "spacing": 0.125, "margin": 0.125, "allowRotation": true, "allowScale": false }
}
```

```json
{
  "applied": true,
  "revision": 13,
  "results": [
    {
      "sheetId": "a3f19c02",
      "name": "Sheet 1",
      "elements": [ /* repositioned */ ],
      "stats": { "utilization": 0.812, "placed": 24, "overflow": 0, "rows": 6, "scale": 1, "durationMs": 41, "strategy": "maxrects", "orientation": "horizontal" },
      "overflowIds": [],
      "suggestedHeightIn": null
    }
  ],
  "stats": { "sheets": [ /* … */ ], "totals": { "sheetCount": 1, "images": 3, "copies": 24, "printLengthIn": 36, "materialSqFt": 5.625 } }
}
```

`apply: false` is a dry run. When designs overflow, `suggestedHeightIn` is the
smallest legal height that would hold them (`requiredSheetHeight()` snapped by
`normalizeHeight()`).

`GET /sessions/{id}/layout` returns just the required heights, no packing applied.

#### `GET|POST /sessions/{id}/pricing`

`GET ?quantity=10` prices a hypothetical quantity without storing it.
`POST { "quantity": 10 }` stores it.

```json
{
  "pricing": {
    "quantity": 10, "currency": "USD",
    "unitPrice": 11.34, "discount": 0.1, "discountedUnitPrice": 10.21, "total": 102.06,
    "unitPriceCents": 1021, "totalPriceCents": 10206,
    "sheets": [ { "sheetId": "a3f19c02", "name": "Sheet 1", "widthIn": 22.5, "heightIn": 36, "unitPrice": 11.34, "discount": 0.1, "discountedUnitPrice": 10.21, "total": 102.06 } ],
    "formatted": { "unitPrice": "$11.34", "discountedUnitPrice": "$10.21", "total": "$102.06" }
  },
  "stats": { "…": "…" }
}
```

> **Multi-sheet pricing.** `calculatePrice()` prices *one* sheet. A session may
> hold several, so it is called once per sheet at the same quantity (the shopper
> buys N copies of the complete set) and the results are summed. That is
> composition, not a new formula — the rate, the $5 minimum and the 5/10/25-copy
> tiers all stay in `lib/presets.ts`.

#### `GET|POST /sessions/{id}/validate`

```json
{
  "valid": false,
  "exportable": true,
  "issues": [ { "severity": "warning", "code": "low-dpi", "message": "2 designs print below 150 DPI at the current size." } ],
  "sheets": [ { "sheetId": "a3f19c02", "name": "Sheet 1", "issues": [ /* … */ ] } ]
}
```

`exportable` is true when no **error**-severity issue is present. Warnings never
block — the shopper acknowledges them, matching today's behaviour.
Codes: `empty-sheet` and `missing-asset` are errors; `low-dpi`, `overlap` and
`out-of-bounds` are warnings.

#### `GET /sessions/{id}/preview`

A read model for drawing a lightweight preview without the canvas: sheet
geometry, `outputPx`, per-design bounding boxes from `elementAABB()`, asset
URLs, stats, pricing, validation and `readyForCart`.

---

### Cart

#### `POST /sessions/{id}/artifacts/presign`

```json
{ "orderId": "GS-20260727-A4K9", "files": [ { "name": "spring-tees-300dpi.png", "format": "png" } ] }
```

```json
{
  "orderId": "GS-20260727-A4K9",
  "prefix": "gang-sheets/8f14e45f-.../orders/GS-20260727-A4K9",
  "uploads": [ { "name": "spring-tees-300dpi.png", "format": "png", "s3Key": "gang-sheets/8f14e45f-.../orders/GS-20260727-A4K9/spring-tees-300dpi.png", "contentType": "image/png", "url": "https://bucket.s3...", "requiredHeaders": { "Content-Type": "image/png" } } ],
  "expiresIn": 900
}
```

#### `POST /sessions/{id}/finalize` — **Add to Cart**

```json
{
  "orderId": "GS-20260727-A4K9",
  "name": "Spring Tees — Batch 12",
  "quantity": 10,
  "agreedToTerms": true,
  "artifacts": [ { "name": "spring-tees-300dpi.png", "s3Key": "gang-sheets/8f14e45f-.../orders/GS-20260727-A4K9/spring-tees-300dpi.png", "format": "png", "sizeBytes": 48211904 } ]
}
```

**Response 201**

```json
{
  "created": true,
  "cartItem": {
    "orderId": "GS-20260727-A4K9",
    "sessionId": "8f14e45f-ceea-467a-9c1b-2b1f2e0d4a77",
    "sku": "DTF-GANG-SHEET",
    "name": "Spring Tees — Batch 12",
    "quantity": 10,
    "currency": "USD",
    "unitPriceCents": 1021,
    "totalPriceCents": 10206,
    "unitPrice": 10.21,
    "totalPrice": 102.06,
    "priceBreakdown": { "…": "…" },
    "metrics": {
      "widthIn": 22.5, "heights": [36], "sheetCount": 1,
      "imageCount": 3, "copyCount": 24,
      "printLengthIn": 36, "printLengthLabel": "3'",
      "materialSqFt": 5.625, "dpi": 300,
      "warnings": [ { "code": "low-dpi", "message": "2 designs print below 150 DPI at the current size." } ]
    },
    "externalCustomerId": "cus_88213",
    "externalCartId": null,
    "artifacts": [ { "name": "spring-tees-300dpi.png", "format": "png", "sizeBytes": 48211904, "url": "https://bucket.s3.../...&X-Amz-Signature=..." } ],
    "createdAt": "2026-07-27T09:41:22.000Z",
    "verification": { "algorithm": "HMAC-SHA256", "issuedAt": 1785490882000, "signature": "kQ8f2ZvR1sLxN..." }
  }
}
```

**Server-side gates.** The server re-runs `runQualityChecks()`, confirms every
declared artifact actually exists in S3, and **recomputes the price from stored
state** — nothing about the money is taken from the request body, so a tampered
client cannot discount its own order. `agreedToTerms` must be `true`.

**Price signature.** `verification.signature` is HMAC-SHA256, keyed with
`STORE_HANDOFF_SECRET`, over this canonical string:

```
v1|<orderId>|<sessionId>|<quantity>|<unitPriceCents>|<totalPriceCents>|<currency>|<issuedAt>
```

Field-ordered and pipe-joined, never `JSON.stringify` (key order is not
guaranteed across runtimes). Verify it before trusting a price that arrived via
`postMessage`, or skip it and read the item back server-to-server instead.

#### `GET /api/v1/gang-sheet/cart-items/{orderId}` — server-to-server

`Authorization: Bearer <STORE_API_KEY>`. `?snapshot=1` includes the full builder
state for reprints (large). Returns fresh presigned download URLs each call.

#### `PATCH /api/v1/gang-sheet/cart-items/{orderId}`

Report the outcome back: `{ "status": "added" | "failed" | "pending", "externalCartId": "cart_991" }`.
Informational — it lets support spot orders that were built but never made it
into a cart.

---

## Full flow

```
modfirst.com server                  Builder API                      Browser
────────────────────────────────────────────────────────────────────────────
1. mint handoff token
2. POST /sessions ──────────────────► create session
   ◄─────────────────────────── { session, token, builderUrl }
3. render iframe at builderUrl ─────────────────────────────────────► load
                                                          4. GET /sessions/{id}
                                     presign ◄──────────── 5. upload designs
                                     PUT ◄──────────────────────── S3
                                     POST /assets ◄──────── register
                                     PATCH /sessions/{id} ◄ autosave (1.2 s debounce)
                                     POST /layout ◄──────── auto-nest
                                     GET /pricing ◄──────── live price
                                                          6. click Add to Cart
                                     GET /validate ◄─────── pre-flight
                                                             render PNG/PDF
                                     artifacts/presign ◄───
                                     PUT ◄──────────────────────── S3
                                     POST /finalize ◄──────
   ◄──────────── postMessage gangsheet:add-to-cart ──────────────────
7. add line item, redirect to /cart
   ─────────────► postMessage gangsheet:cart-accepted ──────────────►
```

See [`INTEGRATION-modfirst.md`](./INTEGRATION-modfirst.md) for the storefront
side, testing instructions and migration notes.
