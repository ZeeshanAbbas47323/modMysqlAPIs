// Gallery: session 1 uploads a design, session 2 (same customer) sees and imports it.
import { createHmac } from "node:crypto";

const B = (process.env.GS_BASE_URL ?? "http://localhost:3101") + "/api/v1/gang-sheet";
const SECRET = "a".repeat(64);
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAQAAAACCAYAAACiPFNhAAAAFklEQVR4nGP8//8/AzbAxIAHjEqSKgkAdIQDAfhFHM8AAAAASUVORK5CYII=",
  "base64");

let pass = 0, fail = 0;
const check = (l, c, x) => { if (c) { pass++; console.log("  ✓ " + l); } else { fail++; console.log("  ✗ " + l, x === undefined ? "" : JSON.stringify(x)); } };

const b64url = (b) => b.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const mint = (c) => { const p = b64url(Buffer.from(JSON.stringify(c), "utf8")); return `${p}.${b64url(createHmac("sha256", SECRET).update(p).digest())}`; };

const call = async (path, opts = {}, tok) => {
  const r = await fetch(`${B}${path}`, {
    ...opts,
    headers: { ...(opts.body ? { "Content-Type": "application/json" } : {}), ...(tok ? { "X-Gang-Sheet-Token": tok } : {}) },
    ...(opts.body ? { body: JSON.stringify(opts.body) } : {}),
  });
  const t = await r.text();
  let b; try { b = JSON.parse(t); } catch { b = t; }
  return { status: r.status, body: b };
};

const CUSTOMER = "cus_gallery_" + Date.now();
const now = Date.now();
const handoff = () => mint({ customerId: CUSTOMER, issuedAt: now, expiresAt: now + 3e5 });

const openSession = async (name) => {
  const r = await call("/sessions", { method: "POST", body: { handoffToken: handoff(), name } });
  return { id: r.body.session.id, tok: r.body.token };
};

// ── Session 1: upload a design ────────────────────────────────────────────
console.log("Session 1 — design upload karo");
const s1 = await openSession("Order 1");
const pres = await call(`/sessions/${s1.id}/assets/presign`, { method: "POST", body: { assetId: "logo1", contentType: "image/png" } }, s1.tok);
await fetch(pres.body.url, { method: "PUT", headers: { "Content-Type": "image/png" }, body: PNG });
const reg = await call(`/sessions/${s1.id}/assets`, {
  method: "POST",
  body: { id: "logo1", s3Key: pres.body.s3Key, name: "my-logo.png", mimeType: "image/png", naturalWidth: 4, naturalHeight: 2, sizeBytes: PNG.length, dpi: 300 },
}, s1.tok);
check("design registered", reg.status === 201, reg.body);

// ── Session 2: same customer, should see it ───────────────────────────────
console.log("\nSession 2 — wahi customer");
const s2 = await openSession("Order 2");
check("nayi session khaali hai", (await call(`/sessions/${s2.id}`, {}, s2.tok)).body.session.assets.length === 0);

const gal = await call(`/sessions/${s2.id}/gallery`, {}, s2.tok);
check("gallery → 200", gal.status === 200, gal.body);
check("purani design dikh rahi hai", gal.body.items?.some((i) => i.name === "my-logo.png"), gal.body.items?.map(i => i.name));
check("thumbnail URL mila", !!gal.body.items?.[0]?.url);
check("abhi imported nahi", gal.body.items?.[0]?.alreadyImported === false);

// ── Import ────────────────────────────────────────────────────────────────
console.log("\nImport");
const imp = await call(`/sessions/${s2.id}/gallery`, { method: "POST", body: { assetId: gal.body.items[0].id } }, s2.tok);
check("import → 201", imp.status === 201, imp.body);
check("naya asset id (copy, reference nahi)", imp.body.asset?.id !== gal.body.items[0].id);
check("key session 2 ke andar", imp.body.asset?.s3Key?.includes(s2.id), imp.body.asset?.s3Key);
check("naam barqarar", imp.body.asset?.name === "my-logo.png");
check("session mein aa gaya", (await call(`/sessions/${s2.id}`, {}, s2.tok)).body.session.assets.length === 1);

const gal2 = await call(`/sessions/${s2.id}/gallery`, {}, s2.tok);
check("dobara import ka option band", gal2.body.items?.[0]?.alreadyImported !== undefined);

// ── Isolation: dusra customer kuch na dekhe ───────────────────────────────
console.log("\nDusra customer");
const other = await call("/sessions", { method: "POST", body: { handoffToken: mint({ customerId: "cus_someone_else", issuedAt: now, expiresAt: now + 3e5 }) } });
const og = await call(`/sessions/${other.body.session.id}/gallery`, {}, other.body.token);
check("dusre customer ko meri design nahi dikhti", !og.body.items?.some((i) => i.name === "my-logo.png"), og.body.items?.map(i => i.name));
const steal = await call(`/sessions/${other.body.session.id}/gallery`, { method: "POST", body: { assetId: gal.body.items[0].id } }, other.body.token);
check("dusra customer import nahi kar sakta → 404", steal.status === 404, steal.body);

// ── Guest (koi customer id nahi) ──────────────────────────────────────────
const guest = await call("/sessions", { method: "POST", body: { name: "guest" } });
const gg = await call(`/sessions/${guest.body.session.id}/gallery`, {}, guest.body.token);
check("guest ko khaali gallery (error nahi)", gg.status === 200 && gg.body.items.length === 0, gg.body);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
