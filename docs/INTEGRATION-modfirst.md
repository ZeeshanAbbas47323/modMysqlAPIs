# modfirst.com ↔ Gang Sheet Builder integration

How the storefront opens the builder, and how a finished gang sheet becomes a
cart line item.

API reference: [`API-gang-sheet.md`](./API-gang-sheet.md)

---

## Architecture

```
┌─────────────────────────── modfirst.com ───────────────────────────┐
│  /products/gang-sheet                                              │
│  ┌──────────────────────────────────────────────────────────────┐  │
│  │  <iframe src="builder.modfirst.com/builder?session=…&token=…">│  │
│  │                                                              │  │
│  │            The Gang Sheet Builder, unchanged                 │  │
│  │            (Export button → "Add to Cart")                   │  │
│  └──────────────────────────────────────────────────────────────┘  │
│         ▲ postMessage: ready, state-changed, add-to-cart           │
│         ▼ postMessage: cart-accepted, cart-rejected                │
│                                                                    │
│  /api/gang-sheet/start   → mints handoff token, POSTs /sessions    │
│  /api/cart/items         → reads cart-items/{orderId}, adds line   │
└────────────────────────────────────────────────────────────────────┘
```

The shopper never signs in twice: modfirst.com mints a short-lived signed token
identifying its customer, and the builder binds the session to that identity.

---

## Setup

### 1. Database

Fresh install — `db/schema.sql` already contains the new tables:

```bash
mysql -u root -p < db/schema.sql
```

Existing install — apply the additive migrations in order:

```bash
mysql -u root -p gangsheet < db/migrations/001_gang_sheet_api.sql
mysql -u root -p gangsheet < db/migrations/002_products_and_editing.sql
mysql -u root -p gangsheet < db/migrations/003_export_header.sql
```

001 only runs `CREATE TABLE IF NOT EXISTS`; 003 adds one nullable column
(`gang_sheet_sessions.external_customer_name`). Both are safe to apply while the
current builder is live.

### 2. Environment

On the **builder** host:

```bash
# Origins allowed to embed the builder and call /api/v1 cross-origin.
ALLOWED_ORIGINS=https://modfirst.com,https://www.modfirst.com

# Shared with modfirst.com. Signs the inbound handoff token AND the outbound
# cart-price signature. 32+ chars.
STORE_HANDOFF_SECRET=<64 hex chars>

# Server-to-server bearer for cart-item reads. 32+ chars, never sent to a browser.
STORE_API_KEY=<64 hex chars>
```

Generate both:

```bash
node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"
```

On the **modfirst.com** host: the same `STORE_HANDOFF_SECRET` and
`STORE_API_KEY`, plus `GANG_SHEET_API=https://builder.modfirst.com`.

> `ALLOWED_ORIGINS` also drives the `frame-ancestors` CSP on `/builder`
> (`next.config.mjs`). An origin missing from that list cannot frame the builder
> at all — this is the first thing to check if the iframe renders blank.

### 2b. Pass the sheet size the shopper chose

Send the selected size when opening a session, or the builder opens on the
product's smallest sheet and the shopper designs on a size they are not paying
for:

```json
{
  "productId": "build-your-own-gangsheet",
  "quantity": 1,
  "widthIn": 22.5,
  "heightIn": 60
}
```

Both fields are optional and neither can fail the call — an integration that
sends nothing, or sends something unusable, still gets a session on the
product's default size.

The response says what the session actually opened on:

```json
"size": {
  "requested": { "widthIn": 22, "heightIn": 61 },
  "applied":   { "widthIn": 22.5, "heightIn": 72 },
  "notices": [
    "widthIn 22\" does not match this product's roll width; the session uses 22.5\".",
    "heightIn 61\" is not a size this product offers; the nearest, 72\", was used."
  ]
}
```

- **`heightIn` is snapped to a size the product sells**, so the two ladders can
  drift without producing an unsellable sheet. Below the smallest it opens on
  the smallest, above the largest on the largest.
- **`widthIn` is checked, not applied.** The roll a product prints on belongs to
  the product; a session cannot open on a width the press does not run. Send it
  anyway — a mismatch comes back in `notices` instead of going unnoticed.
- **Each product has its own roll width and its own sizes**, both already in
  `GET /api/v1/gang-sheet/products`. Read them from there rather than assuming
  22.5"; today the catalogue also has 43" and 22" products.
- **`notices` is advisory.** It is empty when everything was honoured, and the
  call succeeds either way.

Sending `state` (restoring a saved build) ignores both fields — those sheets
keep the sizes they were saved with.

### 3. Exported sheets carry an identification strip

Every exported PNG and PDF now has a strip above the sheet carrying the order
number, the customer name (from `customerName` on the handoff token), the sheet
name, its size, and — for multi-sheet builds — which sheet it is.

Two things follow from it:

- **The file is taller than the sheet.** A 22.5 × 24 in sheet exports as
  22.5 × 24.9 in: the strip is 4% of the roll width. The printable area below it
  is still exactly the sheet that was ordered and priced; nothing about pricing
  or nesting changed.
- **Without `customerName`, the strip just omits the name.** Nothing breaks.

### 4. Storage — nothing to configure

Designs and rendered print files are uploaded with a `PUT` to a short-lived
signed URL, exactly as before. What changed with the move to Bunny Edge Storage
is where that URL points: at the **builder's own origin**
(`/api/storage/...`), which streams the bytes on to storage.

There is therefore **no bucket CORS policy to set** any more. Cross-origin
uploads are governed by `ALLOWED_ORIGINS`, the same allowlist that controls the
iframe embed and the `/api/v1` calls — so if the embed works, uploads work.

Two things to keep in mind:

- `PUBLIC_ORIGIN` must be set on the builder, or the `url` returned by the
  presign endpoints comes back relative and is unusable from your side.
- The `Content-Type` you send with the `PUT` must match the `contentType` you
  declared when presigning; it is covered by the signature. This is the same
  rule presigned S3 uploads enforced.

> This requirement is not new to the API layer: the existing gallery and export
> uploads (`lib/gallery.ts`, `lib/exportStorage.ts`) already PUT from the
> browser, so a working standalone deployment already has a rule for its own
> origin. You only need to add origins, not invent the policy.

If the upload fails you will see a message naming the origin that was blocked —
that is the value to add to `AllowedOrigins`.

### 4b. Transfers by size — let the builder make the sheet

For a product where the shopper only picks a size and a quantity, the sheet
does not have to be designed at all. `auto-build` takes the artwork and the
print size and works out the rest: how the copies are arranged, how tall each
sheet has to be, and how many sheets it takes.

The arrangement comes from the same packer behind the builder's Auto Build
button, so the API and the UI cannot lay the same order out differently.

Four calls, three of which already exist:

```js
// 1. open a session against the product
const { session, token } = await post("/api/v1/gang-sheet/sessions", {
  productId: "dtf-transfers-by-size",
});

// 2. + 3. upload the artwork the usual way (presign, PUT, register)
const { assetId, s3Key, url } = await post(
  `/api/v1/gang-sheet/sessions/${session.id}/assets/presign`,
  { contentType: "image/png" }, token);
await fetch(url, { method: "PUT", headers: { "Content-Type": "image/png" }, body: file });
await post(`/api/v1/gang-sheet/sessions/${session.id}/assets`,
  { id: assetId, s3Key, mimeType: "image/png", naturalWidth, naturalHeight,
    sizeBytes: file.size, name: file.name }, token);

// 4. say how big and how many — the sheet builds itself
const built = await post(`/api/v1/gang-sheet/sessions/${session.id}/auto-build`, {
  items: [{ assetId, widthIn: 4, heightIn: 4, quantity: 200 }],
}, token);
```

`built` reports the sheets that were created, how many copies were placed, and
the catalogue price:

```json
{
  "sheets": [{ "name": "Sheet 1", "widthIn": 22.5, "heightIn": 168, "elementCount": 200 }],
  "placed": 200,
  "requested": 200,
  "unplaceable": [],
  "pricing": { "total": 94.5, "formatted": { "total": "$94.50" } }
}
```

Then open `session.builderUrl` as you would for any other build — the shopper
sees the finished sheet and can adjust it, or go straight to Add to Cart.

Worth knowing:

- **`items` takes several entries**, so one order can mix sizes: a chest print
  and a sleeve print are packed together rather than onto separate sheets.
- **Sheet height is chosen, not supplied.** Each sheet is packed at the
  product's tallest allowed height before another is opened, then shrunk to the
  smallest height on the ladder that still holds it.
- **`unplaceable` is not an error.** Artwork wider than the roll comes back
  there with nothing placed; show it to the shopper rather than treating the
  call as a failure.
- **Upload first.** An `assetId` the session has never seen is rejected, since
  the resulting sheet could not be rendered.

### 5. Storefront page

```html
<div id="gang-sheet"></div>
<script src="https://builder.modfirst.com/embed/gangsheet-embed.js"></script>
<script>
  GangSheetBuilder.mount({
    target: '#gang-sheet',
    height: '85vh',
    createSession: () =>
      fetch('/api/gang-sheet/start', { method: 'POST' }).then((r) => r.json()),
    onAddToCart: async (cartItem) => {
      const res = await fetch('/api/cart/items', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ orderId: cartItem.orderId }),
      });
      if (!res.ok) throw new Error('Could not add this gang sheet to your cart.');
    },
    redirectUrl: '/cart',
    onError: (message) => console.error('[gang sheet]', message),
  });
</script>
```

`onAddToCart` may return a promise. Resolving sends `cart-accepted` to the
builder (which shows the success state); rejecting sends `cart-rejected` with
your message, and the shopper can retry without rebuilding.

---

## Storefront endpoints (reference implementation)

Next.js App Router. Adapt the cart calls to your own cart layer — everything
else is the contract.

### `POST /api/gang-sheet/start`

```ts
// app/api/gang-sheet/start/route.ts  — on modfirst.com
import { createHmac } from "node:crypto";
import { getCurrentCustomer } from "@/lib/auth"; // your own session

const API = process.env.GANG_SHEET_API!;
const SECRET = process.env.STORE_HANDOFF_SECRET!;

/** base64url(payload) + "." + base64url(hmac) — see lib/server/api/handoff.ts */
function mintHandoffToken(claims: Record<string, unknown>): string {
  const b64 = (b: Buffer) =>
    b.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const payload = b64(Buffer.from(JSON.stringify(claims), "utf8"));
  const sig = b64(createHmac("sha256", SECRET).update(payload).digest());
  return `${payload}.${sig}`;
}

export async function POST() {
  const customer = await getCurrentCustomer(); // may be null for guests
  const now = Date.now();

  const handoffToken = mintHandoffToken({
    customerId: customer?.id,
    // Printed on the identification strip above every exported sheet, so the
    // print room can match film to an order without opening the file. Optional
    // — omit it and the strip simply carries the order number.
    customerName: customer?.name,
    cartId: customer?.cartId,
    email: customer?.email,
    issuedAt: now,
    expiresAt: now + 5 * 60_000, // keep it short — it is redeemed immediately
  });

  const res = await fetch(`${API}/api/v1/gang-sheet/sessions`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ handoffToken }),
    cache: "no-store",
  });

  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    return Response.json(
      { error: err?.error?.message ?? "Could not start the builder." },
      { status: 502 }
    );
  }

  const { session, token } = await res.json();
  // Only the id and token reach the browser — the handoff token never does.
  return Response.json({ sessionId: session.id, token });
}
```

### `POST /api/cart/items`

Read the price **server-side** rather than trusting the `postMessage` payload:

```ts
// app/api/cart/items/route.ts  — on modfirst.com
const API = process.env.GANG_SHEET_API!;
const KEY = process.env.STORE_API_KEY!;

export async function POST(req: Request) {
  const { orderId } = await req.json();

  const res = await fetch(
    `${API}/api/v1/gang-sheet/cart-items/${encodeURIComponent(orderId)}`,
    { headers: { Authorization: `Bearer ${KEY}` }, cache: "no-store" }
  );
  if (!res.ok) return Response.json({ error: "Unknown gang sheet order." }, { status: 404 });

  const { cartItem } = await res.json();

  await addLineItemToCart({
    sku: cartItem.sku,
    name: cartItem.name,
    quantity: cartItem.quantity,
    unitPriceCents: cartItem.unitPriceCents,   // authoritative
    totalPriceCents: cartItem.totalPriceCents,
    metadata: {
      gangSheetOrderId: cartItem.orderId,
      gangSheetSessionId: cartItem.sessionId,
      sheets: cartItem.metrics.sheetCount,
      heights: cartItem.metrics.heights,
      printLength: cartItem.metrics.printLengthLabel,
      dpi: cartItem.metrics.dpi,
    },
  });

  // Tell the builder the line landed (shows up in support tooling).
  await fetch(`${API}/api/v1/gang-sheet/cart-items/${orderId}`, {
    method: "PATCH",
    headers: { Authorization: `Bearer ${KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({ status: "added" }),
  }).catch(() => {});

  return Response.json({ ok: true });
}
```

**Fetching print files at fulfilment.** Presigned URLs expire (15 min by
default), so re-read the cart item when production needs the files rather than
storing the URL. `?snapshot=1` also returns the full builder state for reprints.

### Verifying the price without a round trip (optional)

If you would rather trust the `postMessage` payload directly:

```ts
import { createHmac, timingSafeEqual } from "node:crypto";

function verifyCartSignature(item: any): boolean {
  const canonical = [
    "v1",
    item.orderId,
    item.sessionId,
    String(item.quantity),
    String(item.unitPriceCents),
    String(item.totalPriceCents),
    item.currency,
    String(item.verification.issuedAt),
  ].join("|");

  const expected = createHmac("sha256", process.env.STORE_HANDOFF_SECRET!)
    .update(canonical)
    .digest("base64")
    .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(item.verification.signature, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}
```

Field-ordered and pipe-joined — never `JSON.stringify`, whose key order is not
guaranteed across runtimes. Reject anything older than a few minutes.

---

## postMessage protocol

Builder → storefront:

| Message | Payload | When |
|---|---|---|
| `gangsheet:ready` | `{ version, sessionId }` | builder mounted and state loaded |
| `gangsheet:state-changed` | `{ sessionId, revision, sheetCount, designCount }` | after each autosave |
| `gangsheet:add-to-cart` | `{ version, sessionId, cartItem }` | finalize succeeded |
| `gangsheet:error` | `{ message, code? }` | load or add-to-cart failed |

Storefront → builder:

| Message | Payload |
|---|---|
| `gangsheet:cart-accepted` | `{ orderId, redirectUrl? }` |
| `gangsheet:cart-rejected` | `{ orderId, message? }` |

Both sides target an explicit origin — never `*`. The builder learns the parent
origin from `?origin=` (set by the loader) or `document.referrer`; with neither
it refuses to post rather than broadcasting the cart payload.

---

## Testing the full flow

### 1. Standalone builder still works (regression check)

```bash
npm run dev
```

Open <http://localhost:3000/builder> with **no** query parameters:

- Upload designs, arrange, nest, set sizes — unchanged.
- The toolbar shows **Export** (not Add to Cart).
- Export → Quality Check → Export modal → files download.
- Reload: the project restores from localStorage.

If any of that differs, the API layer has leaked into standalone mode — that is
a bug, not a trade-off.

### 2. API without a storefront

```bash
# Catalogue — no auth
curl -s localhost:3000/api/v1/gang-sheet/products | jq '.sizes[0]'

# Open a session (no handoff token needed when testing locally)
SESSION=$(curl -s -X POST localhost:3000/api/v1/gang-sheet/sessions \
  -H 'Content-Type: application/json' \
  -d '{"name":"Test sheet","quantity":5}')

ID=$(echo "$SESSION"    | jq -r '.session.id')
TOKEN=$(echo "$SESSION" | jq -r '.token')
echo "$SESSION" | jq -r '.builderUrl'

# Read it back, with derived stats/pricing/validation
curl -s "localhost:3000/api/v1/gang-sheet/sessions/$ID?derived=1" \
  -H "X-Gang-Sheet-Token: $TOKEN" | jq '.session.validation'

# Price at a different quantity (5+ → 5% off)
curl -s "localhost:3000/api/v1/gang-sheet/sessions/$ID/pricing?quantity=10" \
  -H "X-Gang-Sheet-Token: $TOKEN" | jq '.pricing.formatted'

# Wrong token → 404, not 403 (ids are not probeable)
curl -s -o /dev/null -w '%{http_code}\n' \
  "localhost:3000/api/v1/gang-sheet/sessions/$ID" -H 'X-Gang-Sheet-Token: wrong'
```

### 3. API-driven builder, no iframe

Open the `builderUrl` from step 2 directly in a browser tab. The toolbar shows
**Add to Cart** and a sync indicator; changes persist to MySQL instead of
localStorage. Reload the same URL — your work comes back from the server.

> With no parent frame the builder cannot `postMessage`, so Add to Cart still
> creates the order and shows the success panel; only the handoff to the store
> is skipped. Confirm the row landed:
> `SELECT order_id, name, quantity, total_price_cents FROM gang_sheet_cart_items ORDER BY created_at DESC LIMIT 1;`

### 4. Full embedded flow

Serve a test page from a **different origin** than the builder (the loader
checks origins, so `file://` will not do):

```bash
mkdir -p /tmp/store && cd /tmp/store
cat > index.html <<'HTML'
<!doctype html><meta charset="utf-8"><title>Store test</title>
<h1>Gang sheet</h1>
<div id="gang-sheet"></div>
<script src="http://localhost:3000/embed/gangsheet-embed.js"></script>
<script>
  GangSheetBuilder.mount({
    target: '#gang-sheet',
    createSession: () =>
      fetch('http://localhost:3000/api/v1/gang-sheet/sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Embed test' }),
      })
        .then((r) => r.json())
        .then((d) => ({ sessionId: d.session.id, token: d.token })),
    onAddToCart: (item) => { console.log('CART ITEM', item); alert('Added: ' + item.orderId); },
    onError: (m) => console.error(m),
  });
</script>
HTML
npx serve -l 5050 .
```

Set `ALLOWED_ORIGINS=http://localhost:5050` on the builder and restart it, then
open <http://localhost:5050>. Walk the journey: upload → arrange → **Add to
Cart** → the `CART ITEM` payload appears in the console.

> In production `createSession` must run on your **server** so the handoff token
> and its secret never reach a browser. The inline version above is for local
> testing only.

**Add to Cart** works locally with no storage-side setup — uploads go to the
builder's own `/api/storage` route. Only the Bunny env vars need to be present;
see [BUNNY-SETUP.md](./BUNNY-SETUP.md).

### 5. Verify the invariants

```bash
# Idempotency: replaying finalize returns the same item with created:false
curl -s -X POST "localhost:3000/api/v1/gang-sheet/sessions/$ID/finalize" \
  -H "X-Gang-Sheet-Token: $TOKEN" -H 'Content-Type: application/json' \
  -d '{"orderId":"GS-20260727-A4K9","name":"x","agreedToTerms":true,"artifacts":[…]}' \
  | jq '.created'   # → false on the second call

# Price cannot be forged: unitPrice in the body is ignored entirely
# Terms gate: agreedToTerms:false → 422
# Missing uploads: a fabricated s3Key → 422 "Some print files were not uploaded"
```

---

## Migration notes

**Nothing about the standalone builder changed.** The API layer is additive and
inert without `?session=&token=`:

| Area | Standalone (no session params) | API-driven |
|---|---|---|
| Toolbar action | **Export** → Quality Check → Export modal | **Add to Cart** → AddToCartModal |
| Persistence | localStorage (`usePersistence`) | MySQL (`useGangSheetSession`) |
| Asset library | account gallery via `useGallery` | session assets from the API |
| Output | file download | storage upload + cart item |

Both paths call the same `exportPng()` / `exportPdf()` with the same
`ExportContext`, so the produced files are byte-identical.

### What was modified in existing files

| File | Change | Why |
|---|---|---|
| `components/builder/Toolbar.tsx` | Export button branches on `apiDriven`; added a sync indicator; `← Home` hidden when embedded | swap the action without touching the standalone path |
| `components/builder/BuilderShell.tsx` | wrapped in `GangSheetSessionProvider`; renders `AddToCartModal` | mount the session context |
| `hooks/usePersistence.ts` | both effects early-return when `isApiDriven()` | localStorage restore would overwrite the server-side sheet |
| `hooks/useGallery.ts` | effect early-returns when `isApiDriven()` | the account gallery would inject images the shopper never placed |
| `lib/server/schema.ts`, `db/schema.sql` | two new tables | session + cart-item storage |
| `next.config.mjs` | `frame-ancestors` CSP on `/builder` | allow embedding by allowlisted origins only |
| `.env.example` | three optional vars | integration config |

**Untouched:** `lib/store.ts`, `lib/nesting/*`, `lib/units.ts`,
`lib/sheetStats.ts`, `lib/presets.ts`, `lib/export/*`, `lib/text.ts`,
`hooks/useExport.ts`, `hooks/useAutoNest.ts`, `CanvasStage`, `ExportModal`,
`QualityCheckModal`, `PlacementModal`, and every other builder component.

### Rollback

Remove `STORE_HANDOFF_SECRET` and `ALLOWED_ORIGINS` from the environment. The
storefront can no longer mint a valid handoff token or frame the builder, and
every load falls back to standalone. The new tables can stay — nothing else
reads them.

### Housekeeping

Expired draft sessions accumulate. `pruneExpired()` runs opportunistically on
session creation, but a nightly job is more predictable:

```sql
DELETE FROM gang_sheet_sessions
 WHERE status IN ('draft', 'abandoned') AND expires_at < NOW();
```

Finalized sessions are kept — `gang_sheet_cart_items` references them.

### Troubleshooting

| Symptom | Cause |
|---|---|
| iframe renders blank / refused to connect | The storefront origin is missing from `ALLOWED_ORIGINS`, so `frame-ancestors` blocks it. |
| "Could not upload … to storage" after rendering | Storage env not set on the builder (`/api/health/db` → `storageConfigured`), or the `PUT` used a different `Content-Type` than the one presigned. |
| `createSession` fails with "Failed to fetch" | Cross-origin call to `/api/v1` from an origin not in `ALLOWED_ORIGINS`. |
| Handoff token → 401 | `STORE_HANDOFF_SECRET` differs between the two hosts, or the token has expired (keep them ~5 min). |
| `cart-items` → 503 `not_configured` | `STORE_API_KEY` is unset or shorter than 32 characters. |
| Builder opens empty despite a saved sheet | The session id/token pair does not match a stored session — check the `builderUrl` was used verbatim. |
| Nothing arrives at `onAddToCart` | The builder had no parent origin to post to. Pass `?origin=` (the loader does this automatically). |

### Known limits

- **Rate limiting is per process.** Behind multiple instances the effective
  limit multiplies. Move the buckets to Redis, or enforce at the edge, if you
  need a hard global cap.
- **Signed URLs are short-lived** (`STORAGE_URL_TTL`, 15 min). Re-read the
  cart item at fulfilment rather than persisting a URL.
- **One editing surface per session.** Autosave writes unguarded, so two tabs on
  the same session would fight. The revision guard exists (`expectedRevision`)
  if you ever expose multi-tab editing.
- **Text measurement stays client-side.** `measureText()` needs a canvas, so the
  API accepts text element dimensions from the client rather than recomputing
  them. Every other calculation is server-verified.
