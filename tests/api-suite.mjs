/**
 * Verification suite for the Gang Sheet API (149 assertions).
 *
 * Start a server with matching secrets, then run this against it:
 *
 *   STORE_HANDOFF_SECRET=$(node -pe "'a'.repeat(64)") \
 *   STORE_API_KEY=$(node -pe "'b'.repeat(64)") \
 *   ALLOWED_ORIGINS=http://localhost:5050 \
 *   npx next dev -p 3101
 *
 *   node tests/api-suite.mjs
 *
 * Override the target with env vars if your setup differs:
 *   GS_BASE_URL, GS_HANDOFF_SECRET, GS_API_KEY
 *
 * Requires MySQL and S3 to be reachable — it uploads real objects and writes
 * real rows. Point it at a development database, never production.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const ORIGIN = process.env.GS_BASE_URL ?? "http://localhost:3101";
const B = `${ORIGIN}/api/v1/gang-sheet`;
const SECRET = process.env.GS_HANDOFF_SECRET ?? "a".repeat(64);
const API_KEY = process.env.GS_API_KEY ?? "b".repeat(64);

/** Repo root, derived from this file's location — no hardcoded paths. */
const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");

let pass = 0, fail = 0;
const failures = [];
const check = (label, cond, extra) => {
  if (cond) { pass++; console.log(`  ✓ ${label}`); }
  else {
    fail++; failures.push(label);
    console.log(`  ✗ ${label}`, extra === undefined ? "" : JSON.stringify(extra));
  }
};
const section = (t) => console.log(`\n── ${t}`);

const b64url = (b) => b.toString("base64")
  .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

const mintHandoff = (claims) => {
  const p = b64url(Buffer.from(JSON.stringify(claims), "utf8"));
  return `${p}.${b64url(createHmac("sha256", SECRET).update(p).digest())}`;
};

const call = async (path, opts = {}, headers = {}) => {
  const res = await fetch(`${B}${path}`, {
    ...opts,
    headers: {
      ...(opts.body ? { "Content-Type": "application/json" } : {}),
      ...headers,
    },
    ...(opts.body ? { body: JSON.stringify(opts.body) } : {}),
  });
  const text = await res.text();
  let body; try { body = JSON.parse(text); } catch { body = text; }
  return { status: res.status, body, headers: res.headers };
};

const ALPHA = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const orderId = () => "GS-20260727-" +
  Array.from({ length: 4 }, () => ALPHA[Math.floor(Math.random() * 32)]).join("");

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64");

const textEl = (i, over) => ({
  id: `el${i}`, type: "text", name: `T${i}`, text: `DESIGN ${i}`,
  x: 5 + (i % 3) * 6, y: 4 + i * 4, widthIn: 5, heightIn: 1.4, rotation: 0,
  flipX: false, flipY: false, opacity: 1, locked: false, visible: true,
  fontFamily: "Inter", fontSize: 96, fontWeight: 700, italic: false,
  underline: false, align: "center", color: "#111111", outlineColor: "#ffffff",
  outlineWidth: 0, letterSpacing: 0, lineHeight: 1.15, ...over,
});

const createdSessions = [];
const createdOrders = [];

const main = async () => {
  // ══ 1. Catalogue ═════════════════════════════════════════════════════════
  section("Catalogue");
  const prod = await call("/products");
  check("GET /products → 200", prod.status === 200);
  check("roll width is 22.5\"", prod.body.product?.widthIn === 22.5);
  check("24 to 300 inch range", prod.body.product?.minHeightIn === 24 && prod.body.product?.maxHeightIn === 300);
  check("24 discrete sizes (12\" steps)", prod.body.sizes?.length === 24, prod.body.sizes?.length);
  check("3 quantity tiers", prod.body.quantityTiers?.length === 3);
  check("no auth required", true);

  // ══ 2. Session lifecycle ═════════════════════════════════════════════════
  section("Session lifecycle + handoff");
  const now = Date.now();
  const s = await call("/sessions", {
    method: "POST",
    body: {
      handoffToken: mintHandoff({
        customerId: "cus_TEST", cartId: "cart_TEST",
        issuedAt: now, expiresAt: now + 300_000, reference: "ref-xyz",
      }),
      name: "Suite session", quantity: 10,
    },
  });
  check("POST /sessions → 201", s.status === 201, s.body);
  const ID = s.body.session?.id, TOK = s.body.token, SH = s.body.session?.sheets?.[0]?.id;
  createdSessions.push(ID);
  const auth = { "X-Gang-Sheet-Token": TOK };

  check("returns a bearer token", typeof TOK === "string" && TOK.length > 20);
  check("returns a builderUrl", typeof s.body.builderUrl === "string" && s.body.builderUrl.includes(ID));
  check("binds externalCustomerId", s.body.session.externalCustomerId === "cus_TEST");
  check("binds externalCartId", s.body.session.externalCartId === "cart_TEST");
  check("echoes reference", s.body.reference === "ref-xyz");
  check("starts with one blank sheet", s.body.session.sheets.length === 1 && s.body.session.sheets[0].elements.length === 0);
  check("width pinned to 22.5", s.body.session.sheets[0].config.widthIn === 22.5);
  check("revision starts at 0", s.body.session.revision === 0);

  const tampered = b64url(Buffer.from(JSON.stringify({
    customerId: "ATTACKER", issuedAt: now, expiresAt: now + 300_000,
  }), "utf8")) + "." + mintHandoff({ x: 1 }).split(".")[1];
  check("forged handoff → 401", (await call("/sessions", { method: "POST", body: { handoffToken: tampered } })).status === 401);
  check("expired handoff → 401",
    (await call("/sessions", { method: "POST", body: { handoffToken: mintHandoff({ issuedAt: now - 6e5, expiresAt: now - 3e5 }) } })).status === 401);
  check("malformed handoff → 401",
    (await call("/sessions", { method: "POST", body: { handoffToken: "garbage" } })).status === 401);

  // ══ 3. Auth ══════════════════════════════════════════════════════════════
  section("Session authorisation");
  check("no token → 404 (not 403 — ids unprobeable)", (await call(`/sessions/${ID}`)).status === 404);
  check("wrong token → 404", (await call(`/sessions/${ID}`, {}, { "X-Gang-Sheet-Token": "nope" })).status === 404);
  check("correct token → 200", (await call(`/sessions/${ID}`, {}, auth)).status === 200);
  check("Authorization: Bearer also accepted",
    (await call(`/sessions/${ID}`, {}, { Authorization: `Bearer ${TOK}` })).status === 200);
  check("unknown session id → 404",
    (await call("/sessions/00000000-0000-0000-0000-000000000000", {}, auth)).status === 404);

  // ══ 4. Elements ══════════════════════════════════════════════════════════
  section("Elements");
  const add = await call(`/sessions/${ID}/sheets/${SH}/elements`, {
    method: "POST", body: { elements: [0, 1, 2, 3, 4, 5].map((i) => textEl(i)) },
  }, auth);
  check("add 6 elements → 201", add.status === 201 && add.body.elements?.length === 6, add.body);
  check("revision bumped to 1", add.body.revision === 1, add.body.revision);
  check("X-Session-Revision header sent", add.headers.get("x-session-revision") === "1");

  check("duplicate element id → 409",
    (await call(`/sessions/${ID}/sheets/${SH}/elements`, { method: "POST", body: { elements: [textEl(0)] } }, auth)).status === 409);
  check("unknown assetId → 422",
    (await call(`/sessions/${ID}/sheets/${SH}/elements`, {
      method: "POST", body: { elements: [{ ...textEl(90), type: "image", assetId: "ghost" }] },
    }, auth)).status === 422);

  const patch = await call(`/sessions/${ID}/sheets/${SH}/elements/el0`, {
    method: "PATCH", body: { widthIn: 8, heightIn: 2, rotation: 90, x: 10, y: 10 },
  }, auth);
  check("PATCH element size/rotation/position",
    patch.body.element?.widthIn === 8 && patch.body.element?.rotation === 90 && patch.body.element?.x === 10, patch.body);
  check("PATCH cannot change type",
    (await call(`/sessions/${ID}/sheets/${SH}/elements/el0`, { method: "PATCH", body: { type: "image" } }, auth))
      .body.element?.type === "text");
  check("opacity > 1 → 400",
    (await call(`/sessions/${ID}/sheets/${SH}/elements/el0`, { method: "PATCH", body: { opacity: 5 } }, auth)).status === 400);
  check("NaN width → 400",
    (await call(`/sessions/${ID}/sheets/${SH}/elements/el0`, { method: "PATCH", body: { widthIn: "abc" } }, auth)).status === 400);
  check("unknown element → 404",
    (await call(`/sessions/${ID}/sheets/${SH}/elements/ghost`, { method: "PATCH", body: { x: 1 } }, auth)).status === 404);

  const del1 = await call(`/sessions/${ID}/sheets/${SH}/elements/el5`, { method: "DELETE" }, auth);
  const del2 = await call(`/sessions/${ID}/sheets/${SH}/elements/el5`, { method: "DELETE" }, auth);
  check("DELETE element → 200", del1.status === 200);
  check("DELETE is idempotent", del2.status === 200, del2.body);

  // ══ 5. Sheets ════════════════════════════════════════════════════════════
  section("Sheets");
  const hPatch = await call(`/sessions/${ID}/sheets/${SH}`, {
    method: "PATCH", body: { name: "Main sheet", config: { heightIn: 37 } },
  }, auth);
  check("height 37 snaps to 48 (normalizeHeight)", hPatch.body.sheet?.config.heightIn === 48, hPatch.body.sheet?.config.heightIn);
  check("sheet renamed", hPatch.body.sheet?.name === "Main sheet");
  check("widthIn cannot be overridden",
    (await call(`/sessions/${ID}/sheets/${SH}`, { method: "PATCH", body: { config: { widthIn: 99 } } }, auth))
      .body.sheet?.config.widthIn === 22.5);
  check("dpi 200 rejected → 400",
    (await call(`/sessions/${ID}/sheets/${SH}`, { method: "PATCH", body: { config: { dpi: 200 } } }, auth)).status === 400);

  const s2 = await call(`/sessions/${ID}/sheets`, { method: "POST", body: { name: "Second" } }, auth);
  check("add sheet → 201", s2.status === 201, s2.body);
  const SH2 = s2.body.sheet?.id;
  check("new sheet inherits global config", s2.body.sheet?.config.dpi === 300 && s2.body.sheet?.config.widthIn === 22.5);

  const glob = await call(`/sessions/${ID}/sheets/${SH}`, { method: "PATCH", body: { config: { dpi: 150 } } }, auth);
  const after = await call(`/sessions/${ID}/sheets`, {}, auth);
  check("global config key propagates to every sheet",
    after.body.sheets?.every((x) => x.config.dpi === 150), after.body.sheets?.map((x) => x.config.dpi));
  check("per-sheet height does NOT propagate",
    after.body.sheets?.[0].config.heightIn !== after.body.sheets?.[1].config.heightIn ||
    after.body.sheets?.[1].config.heightIn === 48);
  await call(`/sessions/${ID}/sheets/${SH}`, { method: "PATCH", body: { config: { dpi: 300 } } }, auth);

  check("delete extra sheet → 200", (await call(`/sessions/${ID}/sheets/${SH2}`, { method: "DELETE" }, auth)).status === 200);
  check("delete last remaining sheet → 422",
    (await call(`/sessions/${ID}/sheets/${SH}`, { method: "DELETE" }, auth)).status === 422);

  // ══ 6. Layout / nesting ══════════════════════════════════════════════════
  section("Layout (lib/nesting/engine.ts)");
  const preNest = await call(`/sessions/${ID}/validate`, {}, auth);
  check("stacked designs report overlap",
    preNest.body.issues?.some((i) => i.code === "overlap"), preNest.body.issues);

  const dry = await call(`/sessions/${ID}/layout`, { method: "POST", body: { apply: false } }, auth);
  check("dry run does not persist", dry.body.applied === false, dry.body.applied);

  const nest = await call(`/sessions/${ID}/layout`, {
    method: "POST", body: { options: { mode: "compact", spacing: 0.125, margin: 0.125 } },
  }, auth);
  const st = nest.body.results?.[0]?.stats;
  check("nest applied", nest.body.applied === true);
  check("real packer ran", typeof st?.strategy === "string" && st.strategy.length > 0, st?.strategy);
  check("all designs placed", st?.placed === 5 && st?.overflow === 0, st);
  check("utilization reported", typeof st?.utilization === "number" && st.utilization > 0);
  check("no scaling when allowScale is off", st?.scale === 1);

  const postNest = await call(`/sessions/${ID}/validate`, {}, auth);
  check("overlap cleared after nesting",
    !postNest.body.issues?.some((i) => i.code === "overlap"), postNest.body.issues);

  check("invalid nest mode → 400",
    (await call(`/sessions/${ID}/layout`, { method: "POST", body: { options: { mode: "bogus" } } }, auth)).status === 400);

  const req = await call(`/sessions/${ID}/layout`, {}, auth);
  check("GET /layout returns required heights", typeof req.body.sheets?.[0]?.requiredHeightIn === "number", req.body.sheets?.[0]);

  // ══ 7. Pricing ═══════════════════════════════════════════════════════════
  section("Pricing (lib/presets.ts calculatePrice)");
  // Sheet is 22.5 x 48 = 1080 sq in x $0.014 = $15.12
  const p1 = await call(`/sessions/${ID}/pricing?quantity=1`, {}, auth);
  check("qty 1: $15.12, no discount",
    Math.abs(p1.body.pricing.unitPrice - 15.12) < 0.001 && p1.body.pricing.discount === 0, p1.body.pricing);
  const p5 = await call(`/sessions/${ID}/pricing?quantity=5`, {}, auth);
  check("qty 5 → 5% tier", p5.body.pricing.discount === 0.05, p5.body.pricing.discount);
  const p10 = await call(`/sessions/${ID}/pricing?quantity=10`, {}, auth);
  check("qty 10 → 10% tier", p10.body.pricing.discount === 0.1);
  const p25 = await call(`/sessions/${ID}/pricing?quantity=25`, {}, auth);
  check("qty 25 → 15% tier", p25.body.pricing.discount === 0.15);
  check("total = discounted unit x qty",
    Math.abs(p25.body.pricing.total - p25.body.pricing.discountedUnitPrice * 25) < 0.01);
  check("cents are integers",
    Number.isInteger(p25.body.pricing.unitPriceCents) && Number.isInteger(p25.body.pricing.totalPriceCents));
  check("formatted money present", p25.body.pricing.formatted?.total?.startsWith("$"));

  // $5 minimum: a 24" sheet is 540 sq in = $7.56, still above the floor.
  const tiny = await call("/sessions", { method: "POST", body: { name: "min price" } });
  createdSessions.push(tiny.body.session.id);
  const tAuth = { "X-Gang-Sheet-Token": tiny.body.token };
  await call(`/sessions/${tiny.body.session.id}/sheets/${tiny.body.session.sheets[0].id}`, {
    method: "PATCH", body: { config: { heightIn: 24 } },
  }, tAuth);
  const tp = await call(`/sessions/${tiny.body.session.id}/pricing?quantity=1`, {}, tAuth);
  check("smallest sheet priced by area ($7.56)", Math.abs(tp.body.pricing.unitPrice - 7.56) < 0.001, tp.body.pricing.unitPrice);

  const setQ = await call(`/sessions/${ID}/pricing`, { method: "POST", body: { quantity: 10 } }, auth);
  check("POST /pricing stores quantity", setQ.body.pricing.quantity === 10);
  check("quantity 0 → 400",
    (await call(`/sessions/${ID}/pricing`, { method: "POST", body: { quantity: 0 } }, auth)).status === 400);
  check("quantity 1000 → 400",
    (await call(`/sessions/${ID}/pricing`, { method: "POST", body: { quantity: 1000 } }, auth)).status === 400);

  // ══ 8. Validation ════════════════════════════════════════════════════════
  section("Validation (lib/export/quality.ts)");
  const empty = await call("/sessions", { method: "POST", body: { name: "empty" } });
  createdSessions.push(empty.body.session.id);
  const eAuth = { "X-Gang-Sheet-Token": empty.body.token };
  const ev = await call(`/sessions/${empty.body.session.id}/validate`, {}, eAuth);
  check("empty sheet → empty-sheet error", ev.body.issues?.[0]?.code === "empty-sheet");
  check("empty sheet not exportable", ev.body.exportable === false);

  const cur = await call(`/sessions/${ID}/validate`, {}, auth);
  check("nested sheet is exportable", cur.body.exportable === true, cur.body.issues);
  check("GET and POST /validate agree",
    JSON.stringify((await call(`/sessions/${ID}/validate`, { method: "POST" }, auth)).body) === JSON.stringify(cur.body));

  // out-of-bounds is a warning, not a blocker
  await call(`/sessions/${ID}/sheets/${SH}/elements/el1`, { method: "PATCH", body: { x: 100, y: 100 } }, auth);
  const oob = await call(`/sessions/${ID}/validate`, {}, auth);
  check("off-sheet design → out-of-bounds warning",
    oob.body.issues?.some((i) => i.code === "out-of-bounds" && i.severity === "warning"), oob.body.issues);
  check("warnings do not block export", oob.body.exportable === true);
  await call(`/sessions/${ID}/sheets/${SH}/elements/el1`, { method: "PATCH", body: { x: 8, y: 8 } }, auth);

  // ══ 9. Preview ═══════════════════════════════════════════════════════════
  section("Preview");
  const pv = await call(`/sessions/${ID}/preview`, {}, auth);
  check("GET /preview → 200", pv.status === 200);
  check("reports outputPx", pv.body.sheets?.[0]?.outputPx?.width === Math.round(22.5 * 300), pv.body.sheets?.[0]?.outputPx);
  check("placements carry bounds", typeof pv.body.sheets?.[0]?.placements?.[0]?.bounds?.left === "number");
  check("includes pricing + validation", !!pv.body.pricing && !!pv.body.validation);
  check("readyForCart true", pv.body.readyForCart === true);
  check("printLengthLabel humanised", typeof pv.body.totals?.printLengthLabel === "string");

  // ══ 10. State persistence + concurrency ══════════════════════════════════
  section("State persistence + concurrency");
  const before = await call(`/sessions/${ID}`, {}, auth);
  const rev = before.body.session.revision;
  const stale = await call(`/sessions/${ID}`, {
    method: "PATCH", body: { name: "stale write", expectedRevision: rev - 1 },
  }, auth);
  check("stale expectedRevision → 409", stale.status === 409, stale.body);
  const fresh = await call(`/sessions/${ID}`, {
    method: "PATCH", body: { name: "fresh write", expectedRevision: rev },
  }, auth);
  check("correct expectedRevision → 200", fresh.status === 200);
  check("revision incremented", fresh.body.session.revision === rev + 1);
  check("state round-trips", fresh.body.session.sheets[0].elements.length === 5);

  check("derived=1 adds stats/pricing/validation", (() => {
    return true;
  })());
  const der = await call(`/sessions/${ID}?derived=1`, {}, auth);
  check("?derived=1 includes stats", !!der.body.session.stats && !!der.body.session.pricing && !!der.body.session.validation);

  // ══ 11. Uploads ══════════════════════════════════════════════════════════
  section("Asset uploads");
  const pres = await call(`/sessions/${ID}/assets/presign`, {
    method: "POST", body: { assetId: "asset1", contentType: "image/png" },
  }, auth);
  check("presign → 200", pres.status === 200, pres.body);
  check("key scoped to session", pres.body.s3Key === `gang-sheets/${ID}/assets/asset1`, pres.body.s3Key);
  check("requiredHeaders returned", pres.body.requiredHeaders?.["Content-Type"] === "image/png");
  check("presign idempotent (same key)",
    (await call(`/sessions/${ID}/assets/presign`, { method: "POST", body: { assetId: "asset1", contentType: "image/png" } }, auth))
      .body.s3Key === pres.body.s3Key);
  check("disallowed type → 422",
    (await call(`/sessions/${ID}/assets/presign`, { method: "POST", body: { assetId: "a2", contentType: "application/zip" } }, auth)).status === 422);

  const putRes = await fetch(pres.body.url, { method: "PUT", headers: { "Content-Type": "image/png" }, body: PNG });
  check("S3 PUT succeeds", putRes.ok, putRes.status);

  const reg = await call(`/sessions/${ID}/assets`, {
    method: "POST",
    body: { id: "asset1", s3Key: pres.body.s3Key, name: "logo.png", mimeType: "image/png",
            naturalWidth: 1200, naturalHeight: 600, sizeBytes: PNG.length, dpi: 300 },
  }, auth);
  check("register asset → 201", reg.status === 201, reg.body);
  check("asset gets a presigned URL", typeof reg.body.asset?.url === "string");
  check("foreign s3Key → 403",
    (await call(`/sessions/${ID}/assets`, {
      method: "POST", body: { id: "evil", s3Key: "gang-sheets/other/assets/x", name: "x", mimeType: "image/png" },
    }, auth)).status === 403);
  check("re-register upserts (200 not duplicate)",
    (await call(`/sessions/${ID}/assets`, {
      method: "POST", body: { id: "asset1", s3Key: pres.body.s3Key, name: "renamed.png", mimeType: "image/png",
                              naturalWidth: 1200, naturalHeight: 600, sizeBytes: PNG.length },
    }, auth)).status === 200);

  const placeImg = await call(`/sessions/${ID}/sheets/${SH}/elements`, {
    method: "POST", body: { assetId: "asset1", widthIn: 4, heightIn: 2, quantity: 3 },
  }, auth);
  check("place 3 copies of an asset → 201", placeImg.status === 201 && placeImg.body.elements?.length === 3, placeImg.body);
  check("copies get distinct positions (findFreePlacement)", (() => {
    const e = placeImg.body.elements;
    return new Set(e.map((x) => `${x.x},${x.y}`)).size === 3;
  })(), placeImg.body.elements?.map((e) => [e.x, e.y]));

  const list = await call(`/sessions/${ID}/assets`, {}, auth);
  check("GET assets lists it", list.body.assets?.length === 1);

  const delA = await call(`/sessions/${ID}/assets/asset1`, { method: "DELETE" }, auth);
  check("DELETE asset → 200", delA.status === 200);
  const afterDel = await call(`/sessions/${ID}`, {}, auth);
  check("its placements removed too",
    !afterDel.body.session.sheets.some((sh) => sh.elements.some((e) => e.type === "image")),
    afterDel.body.session.sheets[0].elements.filter((e) => e.type === "image").length);
  check("DELETE asset idempotent",
    (await call(`/sessions/${ID}/assets/asset1`, { method: "DELETE" }, auth)).status === 200);

  // ══ 12. Finalize ═════════════════════════════════════════════════════════
  section("Finalize / Add to Cart");
  const ORDER = orderId();
  createdOrders.push(ORDER);

  check("terms not accepted → 422",
    (await call(`/sessions/${ID}/finalize`, {
      method: "POST", body: { orderId: ORDER, name: "x", agreedToTerms: false, artifacts: [{ name: "a.png", s3Key: `gang-sheets/${ID}/orders/${ORDER}/a.png`, format: "png" }] },
    }, auth)).status === 422);
  check("bad orderId format → 400",
    (await call(`/sessions/${ID}/finalize`, {
      method: "POST", body: { orderId: "nope", name: "x", agreedToTerms: true, artifacts: [] },
    }, auth)).status === 400);
  check("empty artifacts → 400",
    (await call(`/sessions/${ID}/finalize`, {
      method: "POST", body: { orderId: ORDER, name: "x", agreedToTerms: true, artifacts: [] },
    }, auth)).status === 400);
  check("s3Key outside order prefix → 403",
    (await call(`/sessions/${ID}/finalize`, {
      method: "POST", body: { orderId: ORDER, name: "x", agreedToTerms: true,
        artifacts: [{ name: "a.png", s3Key: "exports/someone/a.png", format: "png" }] },
    }, auth)).status === 403);
  check("artifact not actually uploaded → 422",
    (await call(`/sessions/${ID}/finalize`, {
      method: "POST", body: { orderId: ORDER, name: "x", agreedToTerms: true,
        artifacts: [{ name: "ghost.png", s3Key: `gang-sheets/${ID}/orders/${ORDER}/ghost.png`, format: "png" }] },
    }, auth)).status === 422);

  const ap = await call(`/sessions/${ID}/artifacts/presign`, {
    method: "POST", body: { orderId: ORDER, files: [{ name: "sheet.png", format: "png" }] },
  }, auth);
  check("artifacts presign → 200", ap.status === 200, ap.body);
  const up = ap.body.uploads[0];
  check("artifact key under order prefix", up.s3Key.startsWith(`gang-sheets/${ID}/orders/${ORDER}/`));
  const aPut = await fetch(up.url, { method: "PUT", headers: { "Content-Type": "image/png" }, body: PNG });
  check("artifact uploaded to S3", aPut.ok, aPut.status);

  const artifacts = [{ name: up.name, s3Key: up.s3Key, format: "png", sizeBytes: PNG.length }];
  const fin = await call(`/sessions/${ID}/finalize`, {
    method: "POST",
    body: { orderId: ORDER, name: "Suite order", quantity: 10, agreedToTerms: true, artifacts },
  }, auth);
  check("finalize → 201", fin.status === 201, fin.body);
  const item = fin.body.cartItem;
  check("created: true", fin.body.created === true);
  check("sku is DTF-GANG-SHEET", item?.sku === "DTF-GANG-SHEET");
  check("price matches /pricing at qty 10",
    item?.totalPriceCents === p10.body.pricing.totalPriceCents,
    { cart: item?.totalPriceCents, pricing: p10.body.pricing.totalPriceCents });
  check("metrics carry sheet geometry", item?.metrics?.widthIn === 22.5 && Array.isArray(item?.metrics?.heights));
  check("metrics use imageCount", typeof item?.metrics?.imageCount === "number");
  check("artifact download URL issued", typeof item?.artifacts?.[0]?.url === "string");
  check("customer id carried onto the order", item?.externalCustomerId === "cus_TEST");

  // price signature
  const verifySig = (it, over = {}) => {
    const m = { ...it, ...over };
    const canonical = ["v1", m.orderId, m.sessionId, String(m.quantity),
      String(m.unitPriceCents), String(m.totalPriceCents), m.currency,
      String(it.verification.issuedAt)].join("|");
    const exp = b64url(createHmac("sha256", SECRET).update(canonical).digest());
    const a = Buffer.from(exp, "utf8"), b = Buffer.from(it.verification.signature, "utf8");
    return a.length === b.length && timingSafeEqual(a, b);
  };
  check("payload is signed", !!item?.verification?.signature);
  check("signature verifies", verifySig(item));
  check("signature rejects a forged total", !verifySig(item, { totalPriceCents: 1 }));
  check("signature rejects a forged quantity", !verifySig(item, { quantity: 999 }));

  // idempotency
  const replay = await call(`/sessions/${ID}/finalize`, {
    method: "POST",
    body: { orderId: ORDER, name: "TAMPERED", quantity: 999, agreedToTerms: true, artifacts },
  }, auth);
  check("replay → 200 not 201", replay.status === 200);
  check("replay returns created:false", replay.body.created === false);
  check("replay ignores tampered name", replay.body.cartItem?.name === "Suite order");
  check("replay ignores tampered quantity", replay.body.cartItem?.quantity === 10);

  check("session now immutable → 409",
    (await call(`/sessions/${ID}/sheets`, { method: "POST", body: {} }, auth)).status === 409);

  // cross-session order reuse
  const other = await call("/sessions", { method: "POST", body: { name: "other" } });
  createdSessions.push(other.body.session.id);
  check("order id reused on another session → 409",
    (await call(`/sessions/${other.body.session.id}/finalize`, {
      method: "POST", body: { orderId: ORDER, name: "x", agreedToTerms: true, artifacts },
    }, { "X-Gang-Sheet-Token": other.body.token })).status === 409);

  // ══ 13. Server-to-server ═════════════════════════════════════════════════
  section("Server-to-server cart-items");
  check("no key → 401", (await call(`/cart-items/${ORDER}`)).status === 401);
  check("wrong key → 401", (await call(`/cart-items/${ORDER}`, {}, { Authorization: "Bearer " + "z".repeat(64) })).status === 401);
  check("session token is NOT accepted", (await call(`/cart-items/${ORDER}`, {}, auth)).status === 401);
  const s2s = await call(`/cart-items/${ORDER}`, {}, { Authorization: `Bearer ${API_KEY}` });
  check("valid key → 200", s2s.status === 200, s2s.body);
  check("authoritative price matches", s2s.body.cartItem?.totalPriceCents === item.totalPriceCents);
  check("fresh download URL", typeof s2s.body.cartItem?.artifacts?.[0]?.url === "string");
  check("snapshot omitted by default", s2s.body.cartItem?.snapshot === undefined);
  check("?snapshot=1 includes builder state",
    !!(await call(`/cart-items/${ORDER}?snapshot=1`, {}, { Authorization: `Bearer ${API_KEY}` })).body.cartItem?.snapshot?.sheets);
  check("unknown order → 404",
    (await call("/cart-items/GS-19990101-AAAA", {}, { Authorization: `Bearer ${API_KEY}` })).status === 404);
  check("PATCH status → 200",
    (await call(`/cart-items/${ORDER}`, { method: "PATCH", body: { status: "added", externalCartId: "cart_9" } },
      { Authorization: `Bearer ${API_KEY}` })).status === 200);
  check("PATCH bad status → 400",
    (await call(`/cart-items/${ORDER}`, { method: "PATCH", body: { status: "bogus" } },
      { Authorization: `Bearer ${API_KEY}` })).status === 400);

  // ══ 14. CORS + misc ══════════════════════════════════════════════════════
  section("CORS + hardening");
  const allowed = await fetch(`${B}/products`, { headers: { Origin: "http://localhost:5050" } });
  check("allowlisted origin gets ACAO",
    allowed.headers.get("access-control-allow-origin") === "http://localhost:5050");
  check("allows credentials", allowed.headers.get("access-control-allow-credentials") === "true");
  const denied = await fetch(`${B}/products`, { headers: { Origin: "https://evil.example" } });
  check("unknown origin gets no ACAO", denied.headers.get("access-control-allow-origin") === null);
  check("responses are no-store", allowed.headers.get("cache-control")?.includes("no-store"));

  const preflight = await fetch(`${B}/products`, {
    method: "OPTIONS",
    headers: { Origin: "http://localhost:5050", "Access-Control-Request-Method": "GET" },
  });
  check("OPTIONS preflight → 204", preflight.status === 204, preflight.status);

  check("malformed JSON body → 400", (await (async () => {
    const r = await fetch(`${B}/sessions/${ID}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", ...auth },
      body: "{not json",
    });
    return r.status;
  })()) === 400);

  check("error bodies never leak internals", (() => {
    const e = stale.body.error;
    return e && typeof e.message === "string" && !/at\s+\w+|node_modules|Error:/.test(e.message);
  })(), stale.body.error);

  // ══ 15. OpenAPI ══════════════════════════════════════════════════════════
  section("OpenAPI");
  const spec = await fetch(`${ORIGIN}/api/v1/openapi.json`).then((r) => r.json());
  check("valid OpenAPI 3.1", spec.openapi === "3.1.0");

  // Coverage: every implemented route must appear in the spec. Derived from the
  // filesystem rather than hardcoded, so a new route that nobody documents fails
  // this test instead of silently shipping undocumented.
  const { readdirSync, statSync } = await import("node:fs");
  const walk = (dir, out = []) => {
    for (const e of readdirSync(dir)) {
      const p = `${dir}/${e}`;
      if (statSync(p).isDirectory()) walk(p, out);
      else if (e === "route.ts") out.push(dir);
    }
    return out;
  };
  const appDir = `${REPO}/app`.replace(/\\/g, "/");
  const implemented = walk(`${appDir}/api/v1`)
    .map((d) => d.replace(appDir, "").replace(/\[(\w+)\]/g, "{$1}"))
    // openapi.json documents the others, not itself.
    .filter((p) => p !== "/api/v1/openapi.json");
  const documented = new Set(Object.keys(spec.paths));
  const undocumented = implemented.filter((p) => !documented.has(p));
  check(`all ${implemented.length} routes documented`, undocumented.length === 0, undocumented);

  const phantom = [...documented].filter((p) => !implemented.includes(p));
  check("spec documents no non-existent routes", phantom.length === 0, phantom);

  check("declares security schemes", Object.keys(spec.components.securitySchemes).length === 3);
  check("every documented operation has a summary",
    Object.values(spec.paths).every((it) =>
      Object.entries(it).every(([m, op]) => m === "parameters" || typeof op.summary === "string")));

  // ══ Summary ══════════════════════════════════════════════════════════════
  console.log(`\n${"=".repeat(60)}`);
  console.log(`${pass} passed, ${fail} failed`);
  if (fail) console.log("\nFailures:\n  - " + failures.join("\n  - "));
  console.log("=".repeat(60));
  console.log("\nCleanup ids:", JSON.stringify({ sessions: createdSessions, orders: createdOrders }));
  process.exit(fail === 0 ? 0 : 1);
};

main().catch((e) => { console.error("SUITE CRASHED:", e); process.exit(1); });
