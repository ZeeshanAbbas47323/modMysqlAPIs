# Frontend integration guide — Gang Sheet Builder on modfirst.com

For the developer building the modfirst.com side. Everything you need to put the
builder on a page and turn a finished gang sheet into a cart line item.

**You do not need to understand the builder.** It is a self-contained app in an
iframe. Your job is three things:

1. Open a session on **your server** and hand the id + token to the page.
2. Mount the iframe with the loader script.
3. Receive one `onAddToCart` callback and add the line item.

Related: [`AWS-SETUP.md`](./AWS-SETUP.md) (infrastructure) ·
[`API-gang-sheet.md`](./API-gang-sheet.md) (full API reference)

---

## The flow, end to end

```
Shopper                modfirst.com              Your server            Builder
   │                        │                         │                    │
   ├─ clicks "Build" ──────►│                         │                    │
   │                        ├─ POST /api/gang-sheet/start ──►              │
   │                        │                         ├─ mint handoff token
   │                        │                         ├─ POST /sessions ──►│
   │                        │◄── { sessionId, token } ─┤                   │
   │                        ├─ mount iframe ──────────────────────────────►│
   │◄─────────── builder UI (uploads, arranges, prices) ───────────────────┤
   │                        │                         │                    │
   ├─ clicks "Add to Cart" ─────────────────────────────────────────────► │
   │                        │                    (renders, uploads to S3,  │
   │                        │                     creates the cart item)   │
   │                        │◄── postMessage: gangsheet:add-to-cart ───────┤
   │                        ├─ POST /api/cart/items ─►│                    │
   │                        │                         ├─ GET /cart-items/{orderId}
   │                        │                         ├─ add line, return ok
   │                        ├─ postMessage: cart-accepted ────────────────►│
   │◄─ redirected to /cart ─┤                         │                    │
```

Two rules that shape everything below:

- **The handoff token is minted server-side.** It is signed with a shared secret.
  If that secret reaches the browser, anyone can impersonate any customer.
- **Price comes from the API, not the payload.** The `postMessage` payload is
  convenient but arrives through the browser. Read the authoritative figure
  server-to-server (or verify its signature) before charging anyone.

---

## Step 1 — server endpoint to open a session

```ts
// app/api/gang-sheet/start/route.ts
import { createHmac } from "node:crypto";
import { getCurrentCustomer } from "@/lib/auth"; // your existing session helper

const API = process.env.GANG_SHEET_API!;        // https://builder.modfirst.com
const SECRET = process.env.STORE_HANDOFF_SECRET!; // shared with the builder

function b64url(buf: Buffer): string {
  return buf.toString("base64")
    .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** base64url(payload) + "." + base64url(HMAC-SHA256(payload)) */
function mintHandoffToken(claims: Record<string, unknown>): string {
  const payload = b64url(Buffer.from(JSON.stringify(claims), "utf8"));
  return `${payload}.${b64url(createHmac("sha256", SECRET).update(payload).digest())}`;
}

export async function POST() {
  const customer = await getCurrentCustomer(); // null is fine — guests allowed
  const now = Date.now();

  const handoffToken = mintHandoffToken({
    customerId: customer?.id,     // optional
    cartId: customer?.cartId,     // optional
    email: customer?.email,       // optional
    issuedAt: now,                // required
    expiresAt: now + 5 * 60_000,  // required — keep it short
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
  // Only these two values go to the browser. The handoff token never does.
  return Response.json({ sessionId: session.id, token });
}
```

The response shape (`{ sessionId, token }`) is exactly what the loader's
`createSession` must resolve to.

---

## Step 2 — mount the builder

### Plain HTML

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
  });
</script>
```

### React / Next.js

```tsx
"use client";

import { useEffect, useRef, useState } from "react";

const BUILDER_ORIGIN = process.env.NEXT_PUBLIC_GANG_SHEET_ORIGIN!;

declare global {
  interface Window {
    GangSheetBuilder?: {
      mount(options: Record<string, unknown>): { destroy(): void };
    };
  }
}

export function GangSheetBuilderEmbed() {
  const containerRef = useRef<HTMLDivElement>(null);
  const instanceRef = useRef<{ destroy(): void } | null>(null);
  const [status, setStatus] = useState<"loading" | "ready" | "adding" | "error">("loading");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;

    const start = () => {
      if (cancelled || !window.GangSheetBuilder || !containerRef.current) return;

      instanceRef.current = window.GangSheetBuilder.mount({
        target: containerRef.current,
        height: "85vh",
        createSession: () =>
          fetch("/api/gang-sheet/start", { method: "POST" }).then((r) => {
            if (!r.ok) throw new Error("Could not start the builder.");
            return r.json();
          }),
        onReady: () => setStatus("ready"),
        onAddToCart: async (cartItem: { orderId: string }) => {
          setStatus("adding");
          const res = await fetch("/api/cart/items", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ orderId: cartItem.orderId }),
          });
          if (!res.ok) {
            setStatus("ready");
            throw new Error("Could not add this gang sheet to your cart.");
          }
          // The loader navigates once this resolves (see redirectUrl).
        },
        redirectUrl: "/cart",
        onError: (message: string) => {
          setError(message);
          setStatus("error");
        },
      });
    };

    // The loader is a plain script, so add it once and reuse it.
    if (window.GangSheetBuilder) {
      start();
    } else {
      const script = document.createElement("script");
      script.src = `${BUILDER_ORIGIN}/embed/gangsheet-embed.js`;
      script.onload = start;
      script.onerror = () => {
        setError("Could not load the gang sheet builder.");
        setStatus("error");
      };
      document.head.appendChild(script);
    }

    return () => {
      cancelled = true;
      instanceRef.current?.destroy();
    };
  }, []);

  return (
    <div className="relative">
      {status === "loading" && (
        <div className="flex h-[85vh] items-center justify-center">
          <span className="text-sm text-gray-500">Loading the builder…</span>
        </div>
      )}
      {status === "error" && (
        <div role="alert" className="rounded border border-red-300 bg-red-50 p-4 text-sm text-red-800">
          {error}
        </div>
      )}
      <div ref={containerRef} hidden={status === "loading" || status === "error"} />
    </div>
  );
}
```

> Render this component **client-side only**. Under Next.js App Router the
> `"use client"` directive is enough; under the Pages Router use
> `dynamic(() => import(...), { ssr: false })`.

---

## Step 3 — add the line item (server side)

Never trust a price that came through the browser. Read it back:

```ts
// app/api/cart/items/route.ts
const API = process.env.GANG_SHEET_API!;
const KEY = process.env.STORE_API_KEY!; // server-only

export async function POST(req: Request) {
  const { orderId } = await req.json();

  if (typeof orderId !== "string" || !/^GS-\d{8}-[0-9A-HJKMNP-TV-Z]{4}$/.test(orderId)) {
    return Response.json({ error: "Invalid order id." }, { status: 400 });
  }

  const res = await fetch(
    `${API}/api/v1/gang-sheet/cart-items/${encodeURIComponent(orderId)}`,
    { headers: { Authorization: `Bearer ${KEY}` }, cache: "no-store" }
  );
  if (!res.ok) {
    return Response.json({ error: "Unknown gang sheet order." }, { status: 404 });
  }

  const { cartItem } = await res.json();

  await addLineItemToCart({
    sku: cartItem.sku,                        // "DTF-GANG-SHEET"
    name: cartItem.name,
    quantity: cartItem.quantity,
    unitPriceCents: cartItem.unitPriceCents,  // authoritative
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

  // Optional: record that the line landed, for support tooling.
  fetch(`${API}/api/v1/gang-sheet/cart-items/${orderId}`, {
    method: "PATCH",
    headers: { Authorization: `Bearer ${KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({ status: "added" }),
  }).catch(() => {});

  return Response.json({ ok: true });
}
```

Store `gangSheetOrderId` on the line item. It is how you fetch the print files
at fulfilment, and how support traces an order back to a build.

---

## Loader API reference

`GangSheetBuilder.mount(options)` → `{ iframe, sessionId, destroy() }`

| Option | Type | Required | Description |
|---|---|---|---|
| `target` | `string \| Element` | ✅ | Container selector or element. |
| `createSession` | `() => Promise<{ sessionId, token }>` | ✅ | Calls **your** endpoint from step 1. |
| `onAddToCart` | `(cartItem) => void \| Promise<void>` | ✅ | Resolve to accept, reject to refuse. |
| `onReady` | `(sessionId) => void` | — | Builder mounted and state loaded. |
| `onChange` | `({ revision, sheetCount, designCount }) => void` | — | Fires after each autosave. |
| `onError` | `(message, code?) => void` | — | Load or add-to-cart failure. |
| `height` | `string` | — | CSS height, default `80vh`. |
| `redirectUrl` | `string` | — | Navigated to after `onAddToCart` resolves. |

### `onAddToCart` semantics

- **Resolve** → the builder shows its success panel; the loader navigates to
  `redirectUrl` if set.
- **Reject** → the builder shows your error message and the shopper can retry
  **without rebuilding the sheet**. The order already exists server-side, so a
  retry re-sends the same `orderId` and is safe.

Because `/finalize` is idempotent on `orderId`, a retried add never creates a
duplicate order.

---

## The `cartItem` payload

```jsonc
{
  "orderId": "GS-20260727-A4K9",       // stable id — store this
  "sessionId": "8f14e45f-ceea-467a-…",
  "sku": "DTF-GANG-SHEET",
  "name": "Spring Tees — Batch 12",     // shopper-entered
  "quantity": 10,
  "currency": "USD",
  "unitPriceCents": 1021,               // use cents, never the float
  "totalPriceCents": 10206,
  "unitPrice": 10.21,                   // convenience, for display
  "totalPrice": 102.06,
  "priceBreakdown": { "discount": 0.1, "sheets": [ /* per sheet */ ] },
  "metrics": {
    "widthIn": 22.5,
    "heights": [36],
    "sheetCount": 1,
    "imageCount": 3,                    // distinct images (text not counted)
    "copyCount": 24,                    // designs placed
    "printLengthIn": 36,
    "printLengthLabel": "3'",
    "materialSqFt": 5.625,
    "dpi": 300,
    "warnings": []                      // non-blocking pre-flight notes
  },
  "artifacts": [                        // print files; URLs expire (~15 min)
    { "name": "spring-tees-300dpi.png", "format": "png", "sizeBytes": 48211904, "url": "https://…" }
  ],
  "createdAt": "2026-07-27T09:41:22.000Z",
  "verification": { "algorithm": "HMAC-SHA256", "issuedAt": 1785490882000, "signature": "kQ8f2…" }
}
```

### Displaying it on the cart

`metrics` is designed to be shown directly:

```
Gang Sheet — 22.5" × 36"
3 designs · 24 placed · 3' of print · 300 DPI
Qty 10 × $10.21 (10% volume discount)          $102.06
```

### Do not store `artifacts[].url`

Presigned links expire. Re-read the cart item when you need the files.

---

## Verifying the price without a round trip

If you would rather trust the payload directly, check its signature:

```ts
import { createHmac, timingSafeEqual } from "node:crypto";

export function verifyCartSignature(item: any): boolean {
  if (!item?.verification?.signature) return false;

  // Field-ordered and pipe-joined — never JSON.stringify, whose key order is
  // not guaranteed across runtimes.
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
  if (a.length !== b.length || !timingSafeEqual(a, b)) return false;

  // Reject stale payloads even when the signature is valid.
  return Date.now() - item.verification.issuedAt < 10 * 60_000;
}
```

Reading the item server-to-server is still the simpler and more robust option;
signature verification exists for flows that cannot make that call.

---

## postMessage contract

The loader handles this for you. Documented for anyone writing a custom host.

**Builder → storefront**

| Message | Payload |
|---|---|
| `gangsheet:ready` | `{ version, sessionId }` |
| `gangsheet:state-changed` | `{ sessionId, revision, sheetCount, designCount }` |
| `gangsheet:add-to-cart` | `{ version, sessionId, cartItem }` |
| `gangsheet:error` | `{ message, code? }` |

**Storefront → builder**

| Message | Payload |
|---|---|
| `gangsheet:cart-accepted` | `{ orderId, redirectUrl? }` |
| `gangsheet:cart-rejected` | `{ orderId, message? }` |

Both sides target an explicit origin, never `*`. If you write your own host,
**always check `event.origin`** before trusting a message — otherwise any page
that frames you can forge a cart item.

---

## UX notes

**Give it room.** The builder is a full canvas application: a sidebar, canvas,
and properties panel. Below ~1024px wide it is cramped. Either give it the full
content width, or open it in a full-screen modal on small viewports.

**Adding to cart takes time.** The builder renders the print files in the
browser before uploading — a large sheet at 300 DPI can take 30–60 seconds. The
builder shows its own progress bar, so do not add a competing spinner. Do avoid
navigating away: `onAddToCart` fires only when the work is done.

**Do not unmount on route change** while an add is in flight. If your router can
swap the page underneath the iframe, block navigation between `add-to-cart` and
your accept/reject reply.

**Sessions last 14 days** and are extended on every save, so a shopper can leave
and come back. To offer "resume", store the `sessionId` + `token` against the
customer and pass them to the builder URL instead of calling `createSession`.

**Guests work fine.** `customerId` is optional in the handoff token.

---

## Testing

Point at a local builder before wiring the real store:

```bash
# .env.local on modfirst.com
GANG_SHEET_API=http://localhost:3000
NEXT_PUBLIC_GANG_SHEET_ORIGIN=http://localhost:3000
STORE_HANDOFF_SECRET=<same 64-char value as the builder>
STORE_API_KEY=<same 64-char value as the builder>
```

The builder must have your origin in `ALLOWED_ORIGINS`, and its **own** origin
in the S3 bucket's CORS `AllowedOrigins` — see
[`AWS-SETUP.md §3`](./AWS-SETUP.md).

Walk the journey: open the page → upload a design → arrange it → Add to Cart →
confirm the line item and that `gangSheetOrderId` is attached.

Then check the failure paths, which are easy to miss:

| Case | How to trigger | Expected |
|---|---|---|
| Cart rejects the item | make `/api/cart/items` return 500 | builder shows your message, shopper can retry |
| Session expired | wait out `expiresAt`, or delete the row | `onError` with a clear message |
| Empty sheet | click Add to Cart with nothing placed | builder blocks it before calling you |
| Double click | click Add to Cart twice quickly | one order; the second returns the same one |

---

## Checklist

**Infrastructure**
- [ ] `STORE_HANDOFF_SECRET` identical on both hosts, 32+ chars, server-only
- [ ] `STORE_API_KEY` identical on both hosts, server-only
- [ ] modfirst.com origin in the builder's `ALLOWED_ORIGINS`
- [ ] Builder origin in the S3 bucket's CORS `AllowedOrigins`

**Code**
- [ ] `/api/gang-sheet/start` mints the handoff token **server-side**
- [ ] The handoff token and both secrets never reach the browser
- [ ] `/api/cart/items` reads the price server-to-server (or verifies the signature)
- [ ] `unitPriceCents` / `totalPriceCents` used — not the float fields
- [ ] `gangSheetOrderId` stored on the line item
- [ ] Presigned URLs re-fetched at fulfilment, never persisted
- [ ] Builder rendered client-side only
- [ ] `onError` surfaces something the shopper can act on

**Behaviour**
- [ ] Loading state until `onReady`
- [ ] Navigation blocked while an add is in flight
- [ ] Cart rejection leaves the sheet intact for a retry
- [ ] Usable at your narrowest supported breakpoint
