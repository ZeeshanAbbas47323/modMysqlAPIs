# Gang Sheet Builder — project handover

**Read this file first in any new session.** It is the single source of truth for
what this project is, what has been built, and the rules that must not be broken.

Live: **https://builder.modfirst.com** · Storefront: **modfirst.com**

---

## 1. What this is

A DTF/sublimation gang sheet builder. It runs two ways from one codebase:

| Mode | How it starts | Behaviour |
|---|---|---|
| **Standalone** | `/builder` with no query params | The original app. localStorage, **Export** button, file download. |
| **API-driven** | `/builder?session=…&token=…` | Server-backed. **Add to Cart** button, price + order in MySQL. |

Everything is decided by `isApiDriven()` in `lib/embed.ts` — it just checks for
`session` + `token` in the URL.

> **The single most important rule:** standalone mode must never change. Every
> feature added so far is gated so that a URL with no session params behaves
> exactly as it did before the API layer existed. Verify this after any change.

---

## 2. Architecture in one picture

```
modfirst.com (storefront)              builder.modfirst.com (this repo)
─────────────────────────              ────────────────────────────────
/products/gang-sheet
  └─ <iframe> ──────────────────────►  /builder?session=…&token=…
       ▲                                    │
       │ postMessage                        ├─ MySQL   (sessions, orders, products)
       │                                    └─ S3      (designs, print files)
  /api/gang-sheet/start ───────────►  POST /api/v1/gang-sheet/sessions
  /api/cart/items ─────────────────►  GET  /api/v1/gang-sheet/cart-items/{orderId}
```

The storefront needs **exactly two** API calls. Everything else the builder does
itself. See `docs/FRONTEND-INTEGRATION.md`.

---

## 3. Rules that must not be broken

1. **Never re-implement a calculation.** Layout, pricing, geometry, stats and
   quality checks all live in the builder's own modules and are called
   unchanged from the server. The bridge is `lib/server/api/calc.ts` — read its
   header comment before touching anything numeric.

   | Concern | Module |
   |---|---|
   | Nesting | `lib/nesting/engine.ts` |
   | Geometry | `lib/units.ts` |
   | Stats | `lib/sheetStats.ts` |
   | Legacy pricing | `lib/presets.ts` |
   | Quality checks | `lib/export/quality.ts` |

2. **Rasterisation stays in the browser.** `lib/export/{render,png,pdf}.ts` need
   a canvas. The server never renders — the browser uploads finished files to S3
   and passes the keys to `/finalize`.

3. **Money is never taken from the request body.** `/finalize` recomputes the
   price from stored state. Cents (`unitPriceCents`) are authoritative; the
   float fields are display-only.

4. **Tokens are stored hashed.** Session tokens, edit tokens — SHA-256 in the
   DB, raw value returned exactly once.

5. **Unknown + unauthorised both return 404.** Never 403 for a session or order,
   so ids cannot be probed.

6. **Old sessions must keep their old price.** A session with `product_id = NULL`
   prices through the legacy `calculatePrice()` path forever. Never migrate them.

---

## 4. Current state — everything below is built and tested

### Multi-product catalogue
Products live in MySQL with their own roll width, size ladder, pricing formula
and discount tiers. Two are seeded:

| Slug | Width | Sizes |
|---|---|---|
| `build-your-own-gangsheet` | 22.5" | 24 sizes, 24→300" in 12" steps |
| `custom-sublimation-gang-sheets` | 43" | 24, 30, 36, 48, 60, 72, 84, 94 |

Storefront picks one with `POST /sessions { productId: "<slug>" }`.

**Pricing:** `area × pricePerSqIn`, floored at `minPriceCents`, unless a size has
a manual `priceCents` override. Then the quantity tier discount applies.

### Admin (`/admin` → "Products & Pricing")
Full CRUD: products, roll width, formula, size ladder (with per-size manual
price), discount tiers. Requires an admin `gs_session` cookie.

### Design library ("My designs" tab in the sidebar)
Two sources, one UI (`hooks/useDesignLibrary.ts`):

- **API mode** — the customer's artwork from earlier sessions, keyed on
  `externalCustomerId` (from the handoff token) or the signed-in builder
  account. Importing **copies** the S3 object into the new session's prefix.
- **Standalone** — the signed-in account's stored gallery (`/api/assets`).
  Nothing to copy; the design is just pulled into the builder. The tab hides
  itself when signed out.

### Reset
`resetProject()` clears sheets and layout but **keeps the image library**, and
the toolbar no longer calls `clearLocal()`. Re-uploading artwork the shopper
already gave us is the worst thing a reset could do.

### Admin "Edit" on an export
`/admin` → Exports → **Edit** creates a NEW session from the order's snapshot
(`POST /api/v1/admin/exports/{orderId}/edit`) and opens it in a new tab.
Deliberately not the customer's own session — an admin nudging artwork must not
change the order the customer is being charged for.

The route also **copies the S3 objects** into the new session's prefix. That is
not cosmetic: the builder's autosave derives each asset key from the session id
(`gang-sheets/{session}/assets/{id}`), so a copy holding the original session's
keys has them rewritten on first save to paths that hold nothing — and every
image silently breaks. Keep that invariant: a session owns the objects under its
own prefix.

### Edit a placed order
`cartItem.editUrl` (returned once, on the finalize that creates the order) →
`/edit/{orderId}?t=…` → exchanges the edit token for a fresh session token →
builder opens with `&order=…` → button says **"Update order"** → re-finalizing
with the same `orderId` **updates** the cart line and bumps `revision`.

---

## 5. Test suites — run these after any change

All four need MySQL + S3 reachable and write real rows. Point at development
infrastructure, never production.

```bash
# Terminal 1
STORE_HANDOFF_SECRET=$(node -pe "'a'.repeat(64)") \
STORE_API_KEY=$(node -pe "'b'.repeat(64)") \
ALLOWED_ORIGINS=http://localhost:5050 \
npx next start -p 3101

# Terminal 2
GS_BASE_URL=http://localhost:3101 node tests/api-suite.mjs   # 149 assertions
GS_BASE_URL=http://localhost:3101 node tests/gallery.mjs     #  15 assertions
GS_BASE_URL=http://localhost:3101 node tests/edit-flow.mjs   #  26 assertions
GS_BASE_URL=http://localhost:3101 node tests/admin-edit.mjs  #  10 assertions
```

**Expected: 200 passed, 0 failed.**

`admin-edit.mjs` reads `.env` and mints its own admin cookie from `AUTH_SECRET`,
so it must be run from the repo root (it imports `mysql2` and `jose`).

> `window.__builder` is dev-only. To exercise store behaviour against a
> production build, seed `localStorage['gangsheet-project-v1']` and reload —
> `usePersistence` restores it.

`api-suite.mjs` includes a coverage check that fails if a route exists without an
OpenAPI entry — so adding a route means updating `lib/server/api/openapi.ts`.

### Manual browser test
`https://builder.modfirst.com/test/gangsheet-test.html` — product dropdown, live
step indicators, full Add to Cart, cart JSON dump.

Also always check: open `/builder` with **no** query params and confirm it still
shows **Export**, 22.5" × 36", and localStorage persistence.

---

## 6. Environment

```bash
# Core
PUBLIC_ORIGIN=https://builder.modfirst.com   # see the note below — set this
DB_HOST / DB_PORT / DB_USER / DB_PASSWORD / DB_NAME
BUNNY_STORAGE_ZONE / BUNNY_STORAGE_ACCESS_KEY / BUNNY_CDN_URL
AUTH_SECRET
ADMIN_EMAILS=you@modfirst.com

# Storefront integration (all optional — unset = standalone only)
ALLOWED_ORIGINS=https://modfirst.com,https://www.modfirst.com
STORE_HANDOFF_SECRET=<64 hex, identical on both hosts>
STORE_API_KEY=<64 hex, identical on both hosts, server-only>
```

### PUBLIC_ORIGIN — the other classic failure
Behind nginx, `new URL(req.url).origin` is the internal `http://127.0.0.1:3000`.
Any link built from it (admin "Edit", `editUrl`, `builderUrl`) points at the
server's own loopback. `lib/server/api/origin.ts` falls back to
`X-Forwarded-Proto`/`Host`, but **set `PUBLIC_ORIGIN` in production** and stop
depending on the proxy being configured correctly.

### Storage uploads — nginx, not CORS
Storage is Bunny Edge Storage, which has no presigned URLs: the browser PUTs to
a signed `/api/storage/...` URL on **our own origin**, and the app streams the
bytes on to Bunny. So there is no bucket CORS policy to get wrong any more —
but nginx is now on the upload path and needs `client_max_body_size 0` plus
`proxy_request_buffering off` for that location, or large uploads 413.
`docs/BUNNY-SETUP.md §4`.

---

## 7. Deploying

```bash
# Migrations are additive and idempotent — safe on a live database.
mysql -u root -p gangsheet < db/migrations/001_gang_sheet_api.sql
mysql -u root -p gangsheet < db/migrations/002_products_and_editing.sql

git pull && npm ci && npm run build && pm2 reload gangsheet
```

> `next start` caches the `public/` listing at boot — new files there need a
> restart, not just a rebuild.

---

## 8. Where things are

| Path | What |
|---|---|
| `lib/store.ts` | Zustand builder state. **Width is not pinned** — it comes from the product. |
| `lib/embed.ts` | Mode detection + postMessage bridge |
| `lib/server/api/calc.ts` | Bridge to the builder's calculation modules |
| `lib/server/api/products.ts` | Product loading + `priceBuild()` |
| `lib/server/api/sessionStore.ts` | Session persistence, auth, revisions |
| `app/api/v1/gang-sheet/**` | Public API |
| `app/api/v1/admin/products/**` | Admin product CRUD |
| `app/api/v1/admin/exports/[orderId]/edit/` | Admin copy of a customer's sheet |
| `app/api/v1/gang-sheet/cart-items/[orderId]/edit/` | Re-open a placed order |
| `app/edit/[orderId]/page.tsx` | Landing page for `editUrl` |
| `lib/server/api/origin.ts` | Public origin behind a proxy — see §6 |
| `components/admin/ProductsPanel.tsx` | Admin UI |
| `components/builder/AddToCartModal.tsx` | API-mode replacement for ExportModal |
| `hooks/useGangSheetSession.ts` | Load + autosave against the API |
| `hooks/useDesignLibrary.ts` | Past-designs gallery |
| `public/test/gangsheet-test.html` | Manual test page |
| `postman/` | 38-request collection + environments |
| `tests/` | 4 suites, 200 assertions (see §5) |

### Docs
`docs/README.md` (index) · `FRONTEND-INTEGRATION.md` · `API-gang-sheet.md` ·
`AWS-SETUP.md` · `EC2-DEPLOYMENT.md` · `INTEGRATION-modfirst.md` ·
`Gang-Sheet-Builder-Frontend-Integration-Guide.docx` (for the client's developer)

---

## 9. Known gaps / next steps

- **Rate limiting is per Node process.** Behind multiple instances the effective
  limit multiplies. Move to Redis or the load balancer for a hard cap.
- **`editUrl` is issued once.** If the storefront loses it, the order cannot be
  re-opened — by design, since the token is only stored hashed.
- **Text measurement stays client-side** (`measureText()` needs a canvas), so
  text element dimensions are trusted from the client. Everything else is
  server-verified.
- **Abandoned/expired session cleanup** is opportunistic plus a documented cron
  (`docs/EC2-DEPLOYMENT.md §9`). Not automatic on a fresh deploy.

---

## 10. Working notes

- Always run `npx tsc --noEmit`, `npx next lint --max-warnings=0`, and
  `npx next build` before declaring anything done.
- Clean up test rows afterwards — `gang_sheet_sessions` and
  `gang_sheet_cart_items` should be empty on a dev box.
- The user prefers concise Urdu/Hinglish replies and fast iteration.
