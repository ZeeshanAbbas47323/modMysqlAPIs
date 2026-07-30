// Admin "Edit": the copy must own its own S3 objects, or the first autosave
// rewrites the keys to paths that hold nothing and every image breaks.
import { readFileSync } from "node:fs";
import mysql from "mysql2/promise";
import { SignJWT } from "jose";

const env = readFileSync(new URL("../.env", import.meta.url), "utf8");
for (const l of env.split(/\r?\n/)) { const m = l.match(/^([A-Z_0-9]+)=(.*)$/); if (m) process.env[m[1]] = m[2].trim(); }

const ORIGIN = process.env.GS_BASE_URL ?? "http://localhost:3101";
const B = `${ORIGIN}/api/v1/gang-sheet`;
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAQAAAACCAYAAACiPFNhAAAAFklEQVR4nGP8//8/AzbAxIAHjEqSKgkAdIQDAfhFHM8AAAAASUVORK5CYII=",
  "base64");

let pass = 0, fail = 0;
const check = (l, c, x) => { if (c) { pass++; console.log("  ✓ " + l); } else { fail++; console.log("  ✗ " + l, x === undefined ? "" : JSON.stringify(x)); } };

const call = async (path, opts = {}, headers = {}) => {
  const r = await fetch(`${B}${path}`, {
    ...opts,
    headers: { ...(opts.body ? { "Content-Type": "application/json" } : {}), ...headers },
    ...(opts.body ? { body: JSON.stringify(opts.body) } : {}),
  });
  const t = await r.text();
  let b; try { b = JSON.parse(t); } catch { b = t; }
  return { status: r.status, body: b };
};

// admin cookie
const conn = await mysql.createConnection({
  host: process.env.DB_HOST, port: +(process.env.DB_PORT || 3306),
  user: process.env.DB_USER, password: process.env.DB_PASSWORD || "", database: process.env.DB_NAME,
});
const [admins] = await conn.query("SELECT id,email FROM users WHERE role='admin' LIMIT 1");
const cookie = "gs_session=" + await new SignJWT({ email: admins[0].email })
  .setProtectedHeader({ alg: "HS256" }).setSubject(admins[0].id)
  .setIssuedAt().setExpirationTime("1h")
  .sign(new TextEncoder().encode(process.env.AUTH_SECRET));

// ── Place an order that has a real uploaded design ────────────────────────
console.log("Order banao (asset ke saath)");
const s = await call("/sessions", { method: "POST", body: { name: "Admin edit source" } });
const ID = s.body.session.id, TOK = s.body.token, SH = s.body.session.sheets[0].id;
const auth = { "X-Gang-Sheet-Token": TOK };

const pres = await call(`/sessions/${ID}/assets/presign`, { method: "POST", body: { assetId: "src1", contentType: "image/png" } }, auth);
await fetch(pres.body.url, { method: "PUT", headers: { "Content-Type": "image/png" }, body: PNG });
await call(`/sessions/${ID}/assets`, { method: "POST", body: {
  id: "src1", s3Key: pres.body.s3Key, name: "artwork.png", mimeType: "image/png",
  naturalWidth: 4, naturalHeight: 2, sizeBytes: PNG.length, dpi: 300 } }, auth);
await call(`/sessions/${ID}/sheets/${SH}/elements`, { method: "POST", body: { assetId: "src1", widthIn: 4, heightIn: 2, quantity: 1 } }, auth);

const ALPHA = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const orderId = "GS-20260730-" + Array.from({length:4},()=>ALPHA[Math.floor(Math.random()*32)]).join("");
const ap = await call(`/sessions/${ID}/artifacts/presign`, { method: "POST", body: { orderId, files: [{ name: "s.png", format: "png" }] } }, auth);
await fetch(ap.body.uploads[0].url, { method: "PUT", headers: { "Content-Type": "image/png" }, body: PNG });
const fin = await call(`/sessions/${ID}/finalize`, { method: "POST", body: {
  orderId, name: "Admin edit source", quantity: 1, agreedToTerms: true,
  artifacts: [{ name: ap.body.uploads[0].name, s3Key: ap.body.uploads[0].s3Key, format: "png", sizeBytes: PNG.length }] } }, auth);
check("order placed", fin.status === 201, fin.body);

// ── Admin copy ────────────────────────────────────────────────────────────
console.log("\nAdmin copy");
const copy = await fetch(`${ORIGIN}/api/v1/admin/exports/${orderId}/edit`, { method: "POST", headers: { Cookie: cookie } });
const cd = await copy.json();
check("admin edit → 200", copy.status === 200, cd);
const NEW = cd.sessionId;
check("nayi session bani (purani nahi)", NEW && NEW !== ID);

// origin
check("builderUrl localhost pe nahi (PUBLIC_ORIGIN/forwarded)",
  !cd.builderUrl?.includes("localhost") || ORIGIN.includes("localhost"),
  cd.builderUrl);

// ── The actual bug: does the copy own its objects? ────────────────────────
console.log("\nAsset ownership");
const [rows] = await conn.query("SELECT state FROM gang_sheet_sessions WHERE id=?", [NEW]);
const st = typeof rows[0].state === "string" ? JSON.parse(rows[0].state) : rows[0].state;
const a0 = st.assets?.[0];
check("copy mein asset hai", !!a0, st.assets);
check("s3Key naye session ke prefix mein hai",
  a0?.s3Key === `gang-sheets/${NEW}/assets/${a0?.id}`, a0?.s3Key);
check("purani session ka prefix nahi", !a0?.s3Key?.includes(ID), a0?.s3Key);

// The key the builder's autosave WOULD derive must match what is stored —
// that equality is the whole point of the copy.
check("autosave ka derived key stored key se milta hai",
  a0?.s3Key === `gang-sheets/${NEW}/assets/${a0?.id}`);

// And the object must actually be readable at that key.
const presented = await fetch(`${B}/sessions/${NEW}/assets`, { headers: { "X-Gang-Sheet-Token": cd.token ?? "" } });
// no session token returned by admin edit? use the DB-independent route instead
const sess = await call(`/sessions/${NEW}`, {}, { Cookie: cookie });
const url = sess.body.session?.assets?.[0]?.url;
check("presigned URL mila", !!url, sess.body.session?.assets);
if (url) {
  const img = await fetch(url);
  check("S3 se image padhi ja sakti hai", img.ok, img.status);
}

await conn.end();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
