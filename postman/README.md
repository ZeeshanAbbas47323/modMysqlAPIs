# Postman Collection — Gang Sheet Builder API

Live: **https://builder.modfirst.com**

---

## Import (2 minute)

1. Postman kholo → **Import**
2. Yeh dono files drag karo:
   - `Gang-Sheet-Builder.postman_collection.json`
   - `Gang-Sheet-Builder-Production.postman_environment.json`
3. Top-right dropdown se **"Gang Sheet Builder — Production"** select karo
4. Environment mein yeh do values daalo (server ke `.env` se copy karo):
   - `storeApiKey` ← `STORE_API_KEY`
   - `handoffSecret` ← `STORE_HANDOFF_SECRET`

Local testing ke liye `Gang-Sheet-Builder-Local.postman_environment.json`
import karo (`baseUrl = http://localhost:3000`).

> Secrets ke bina bhi zyadatar requests chalengi. Sirf "Create Session (with
> Handoff Token)" aur folder 8 ko in ki zaroorat hai.

---

## Sabse pehle yeh chalao

**`9. Health & Docs → Health Check`**

```json
{ "dbConfigured": true, "s3Configured": true, "db": true }
```

Teeno `true` nahi to aage kuch kaam nahi karega.

---

## Pehla test — 5 requests, isi order mein

| # | Folder | Request |
|---|--------|---------|
| 1 | 2. Session | **Create Session (Guest)** |
| 2 | 5. Elements | **Add Text Elements** |
| 3 | 6. Calculations | **Auto-Nest** |
| 4 | 6. Calculations | **Get Pricing** |
| 5 | 6. Calculations | **Validate** |

`sessionId`, `sessionToken`, `sheetId` **khud save ho jate hain** — copy-paste
nahi karna. Har request ka test script agli ke liye variables set kar deta hai.

Console (bottom-left) mein har request ka summary print hota hai.

---

## Kaun si API kab

### Agar aap **store ka backend** bana rahe ho

Sirf **3 endpoints** chahiye. Baaki sab builder khud karta hai.

| Kab | Request | Folder |
|-----|---------|--------|
| Shopper "Build" pe click kare | **Create Session (with Handoff Token)** | 2 |
| Cart mein line add karni ho | **Get Cart Item** | 8 |
| Cart mein add ho gaya | **Update Cart Item Status** | 8 |

```
Shopper "Build" click
   → aapka server: POST /sessions (handoff token ke saath)
   → { sessionId, token } browser ko bhejo
   → iframe mein builder khulta hai
   → shopper design banata hai, "Add to Cart" karta hai
   → builder postMessage bhejta hai { orderId }
   → aapka server: GET /cart-items/{orderId}   ← ASLI PRICE YAHAN SE
   → cart mein line item add karo
   → PATCH /cart-items/{orderId} { status: "added" }
```

> **Kabhi bhi postMessage wali price pe bharosa mat karo.** Wo browser se hokar
> aati hai. `GET /cart-items/{orderId}` se jo price aati hai wohi authoritative
> hai — seedha database se.

### Agar aap **builder debug** kar rahe ho

Folders 2–7 builder ka apna frontend call karta hai. Yahan sirf testing ke
liye hain — dekhne ke liye ke server pe kya save ho raha hai.

---

## Poora Add to Cart flow

Order zaroori hai:

```
2. Create Session
        ↓
3. Presign Asset Upload → Upload File to S3 → Register Asset
        ↓
5. Place Asset on Sheet
        ↓
6. Auto-Nest → Get Pricing → Validate
        ↓
7. Presign Artifacts → Upload Print File → Finalize
        ↓
8. Get Cart Item
```

**File upload wali 2 requests mein:** Body tab → binary → Select File → koi PNG.

---

## Auth — 3 tareeke

| Kaun | Header | Kis ke liye |
|------|--------|-------------|
| Session token | `X-Gang-Sheet-Token: {{sessionToken}}` | Builder (browser) |
| Store API key | `Authorization: Bearer {{storeApiKey}}` | Store server — **sirf folder 8** |
| Builder cookie | `gs_session` | Signed-in builder account |

Collection mein yeh already set hain — aapko headers manually nahi lagane.

> **Folder 8 sirf store API key leta hai.** Session token bhejoge to 401 milega.
> Yeh jaan boojh kar hai: wo endpoints wo price return karte hain jo shop
> charge karegi, aur wo shopper ke browser se reachable nahi honi chahiye.

---

## Variables

| Variable | Kya | Kahan se |
|----------|-----|----------|
| `baseUrl` | `https://builder.modfirst.com` | Environment |
| `storeApiKey` | Server ka `STORE_API_KEY` | **Aap** |
| `handoffSecret` | Server ka `STORE_HANDOFF_SECRET` | **Aap** |
| `sessionId` | Current session | Auto |
| `sessionToken` | Session ka bearer token | Auto |
| `sheetId` | Pehli sheet | Auto |
| `assetId`, `assetS3Key`, `assetUploadUrl` | Upload ki hui design | Auto |
| `elementId` | Sheet pe rakha design | Auto |
| `orderId` | `GS-YYYYMMDD-XXXX` | Auto (pre-request script) |
| `artifactUploadUrl`, `artifactS3Key`, `artifactName` | Print file | Auto |

---

## 3 sabse common ghaltiyan

### 1. Finalize pe `422 — blocking issues`

Aapne **"Add Sheet"** chalaya aur us sheet pe kuch nahi rakha.

Validation **saari sheets** pe chalti hai. Ek bhi khali sheet → `empty-sheet`
error → poora cart block.

**Fix:** `6. Calculations → Validate` chalao. Response ke `sheets[]` array mein
dekho ke kaun si sheet problem kar rahi hai. Ya to us pe designs rakho, ya
"Delete Sheet" se hata do.

### 2. `cart-items` pe `401`

Session token bhej rahe ho. Wo endpoints sirf `storeApiKey` lete hain.

**Fix:** environment mein `storeApiKey` set karo (server ke `.env` se).

### 3. Finalize pe `422 — print files were not uploaded`

**"2. Upload Print File"** skip kar diya. Server S3 pe check karta hai ke file
waqai maujood hai — sirf key bhej dene se kaam nahi chalta.

**Fix:** upload step chalao, phir finalize.

---

## Error codes

| Code | HTTP | Matlab |
|------|------|--------|
| `bad_request` | 400 | Body/parameter galat |
| `unauthorized` | 401 | Handoff token ya store key galat |
| `forbidden` | 403 | Storage key apne prefix se bahar |
| `not_found` | 404 | Nahi mila — **ya authorised nahi** |
| `conflict` | 409 | Purana revision, ya session finalize ho chuka |
| `gone` | 410 | Session expire/abandon |
| `unprocessable` | 422 | JSON theek, business rule ne reject kiya |
| `rate_limited` | 429 | Zyada requests — `Retry-After` dekho |
| `not_configured` | 503 | Server pe DB/S3/secret set nahi |

> **404 kyun, 403 kyun nahi?**
> Galat token pe 404 milta hai. Yeh jaan boojh kar hai — taake koi guess kar ke
> session ids na dhoond sake.

---

## Pricing samajhne ke liye

`lib/presets.ts` se:

- **Area × $0.014** per square inch
- **Minimum $5** per sheet
- Discounts: **5+ → 5%**, **10+ → 10%**, **25+ → 15%**

Misaal: 22.5" × 48" = 1080 sq in × $0.014 = **$15.12**
Qty 10 pe 10% off → $13.61 × 10 = **$136.08**

Multi-sheet: har sheet ki price alag nikal kar jama hoti hai.

> **Cart mein hamesha `unitPriceCents` / `totalPriceCents` use karo** — float
> fields (`unitPrice`, `totalPrice`) sirf display ke liye hain.

---

## Idempotency

| Request | Dobara chalane pe |
|---------|-------------------|
| **Finalize** | Same `orderId` → **200** (201 nahi), wahi original item. Duplicate order kabhi nahi banta. |
| **Register Asset** | Same `id` → update hota hai, duplicate nahi |
| **Presign** | Same `assetId` → same key, retry safe |
| **DELETE** (koi bhi) | Jo nahi hai usko delete karo → phir bhi 200 |
| **Create Session** | **Naya session banta hai** — yeh idempotent nahi hai |

---

## Automation (CI ke liye)

Newman se poori collection chala sakte ho:

```bash
npm install -g newman

newman run Gang-Sheet-Builder.postman_collection.json \
  --env-var "baseUrl=https://builder.modfirst.com" \
  --env-var "storeApiKey=$STORE_API_KEY" \
  --env-var "handoffSecret=$STORE_HANDOFF_SECRET" \
  --folder "1. Catalogue" \
  --folder "2. Session (START HERE)" \
  --folder "9. Health & Docs"
```

> File-upload wali requests Newman mein tab hi chalengi jab collection ke
> `body.file.src` mein asli path ho. Postman UI mein "Select File" se choose
> karna hota hai.
>
> Poora API suite alag se bhi hai: `node tests/api-suite.mjs` (149 assertions).

---

## Aur documentation

| Kya | Kahan |
|-----|-------|
| Browsable API reference | `https://builder.modfirst.com/api-docs` |
| OpenAPI spec | `https://builder.modfirst.com/api/v1/openapi.json` |
| Frontend developer guide (Word) | `docs/Gang-Sheet-Builder-Frontend-Integration-Guide.docx` |
| Frontend guide (Markdown) | `docs/FRONTEND-INTEGRATION.md` |
| Poora API reference | `docs/API-gang-sheet.md` |
| S3 setup + CORS | `docs/AWS-SETUP.md` |
| EC2 deployment | `docs/EC2-DEPLOYMENT.md` |
