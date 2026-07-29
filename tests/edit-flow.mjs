// Edit flow: place an order, reopen it via editUrl, change it, re-finalize.
const B = (process.env.GS_BASE_URL ?? "http://localhost:3101") + "/api/v1/gang-sheet";
const KEY = "b".repeat(64);
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAQAAAACCAYAAACiPFNhAAAAFklEQVR4nGP8//8/AzbAxIAHjEqSKgkAdIQDAfhFHM8AAAAASUVORK5CYII=",
  "base64");

let pass = 0, fail = 0;
const check = (l, c, x) => { if (c) { pass++; console.log("  ✓ " + l); } else { fail++; console.log("  ✗ " + l, x === undefined ? "" : JSON.stringify(x)); } };

const call = async (path, opts = {}, tok) => {
  const r = await fetch(`${B}${path}`, {
    ...opts,
    headers: { ...(opts.body ? { "Content-Type": "application/json" } : {}), ...(tok ? { "X-Gang-Sheet-Token": tok } : {}), ...(opts.headers ?? {}) },
    ...(opts.body ? { body: JSON.stringify(opts.body) } : {}),
  });
  const t = await r.text();
  let b; try { b = JSON.parse(t); } catch { b = t; }
  return { status: r.status, body: b };
};

const textEl = (i, over = {}) => ({
  id: `e${i}`, type: "text", name: `T${i}`, text: `DESIGN ${i}`,
  x: 6, y: 4 + i * 4, widthIn: 5, heightIn: 1.4, rotation: 0,
  flipX: false, flipY: false, opacity: 1, locked: false, visible: true,
  fontFamily: "Inter", fontSize: 96, fontWeight: 700, italic: false,
  underline: false, align: "center", color: "#111111", outlineColor: "#ffffff",
  outlineWidth: 0, letterSpacing: 0, lineHeight: 1.15, ...over,
});

const ALPHA = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const orderId = "GS-20260729-" + Array.from({length:4},()=>ALPHA[Math.floor(Math.random()*32)]).join("");

// ── 1. Build and place an order ───────────────────────────────────────────
console.log("Order place karo");
const s = await call("/sessions", { method: "POST", body: { name: "Original order", quantity: 1 } });
const ID = s.body.session.id, TOK = s.body.token, SH = s.body.session.sheets[0].id;

await call(`/sessions/${ID}/sheets/${SH}/elements`, { method: "POST", body: { elements: [textEl(0)] } }, TOK);

const upload = async () => {
  const p = await call(`/sessions/${ID}/artifacts/presign`, { method: "POST", body: { orderId, files: [{ name: "sheet.png", format: "png" }] } }, TOK);
  const u = p.body.uploads[0];
  await fetch(u.url, { method: "PUT", headers: { "Content-Type": "image/png" }, body: PNG });
  return [{ name: u.name, s3Key: u.s3Key, format: "png", sizeBytes: PNG.length }];
};

const fin1 = await call(`/sessions/${ID}/finalize`, {
  method: "POST",
  body: { orderId, name: "Original order", quantity: 1, agreedToTerms: true, artifacts: await upload() },
}, TOK);
check("finalize → 201", fin1.status === 201, fin1.body);
const item1 = fin1.body.cartItem;
check("editUrl mila", typeof item1.editUrl === "string" && item1.editUrl.includes(orderId), item1.editUrl);
check("revision = 1", item1.revision === 1);
const price1 = item1.totalPriceCents;
console.log("    original price:", price1, "cents");

// ── 2. Session ab lock honi chahiye ───────────────────────────────────────
check("finalize ke baad session lock", (await call(`/sessions/${ID}/sheets`, { method: "POST", body: {} }, TOK)).status === 409);

// ── 3. editUrl se reopen ──────────────────────────────────────────────────
console.log("\nReopen via editUrl");
const editToken = new URL(item1.editUrl).searchParams.get("t");
check("editUrl mein token hai", !!editToken);

check("galat token → 404", (await call(`/cart-items/${orderId}/edit`, { method: "POST", body: { editToken: "wrong" } })).status === 404);
check("anjaan order → 404", (await call(`/cart-items/GS-19990101-AAAA/edit`, { method: "POST", body: { editToken } })).status === 404);

const reopen = await call(`/cart-items/${orderId}/edit`, { method: "POST", body: { editToken } });
check("reopen → 200", reopen.status === 200, reopen.body);
check("wahi session id", reopen.body.sessionId === ID);
check("naya token mila", reopen.body.token !== TOK);
check("builderUrl mein order hai", reopen.body.builderUrl?.includes("order=" + orderId));
const TOK2 = reopen.body.token;

check("purana token ab kaam nahi karta", (await call(`/sessions/${ID}`, {}, TOK)).status === 404);
check("naya token kaam karta hai", (await call(`/sessions/${ID}`, {}, TOK2)).status === 200);
check("session ab editable", (await call(`/sessions/${ID}`, {}, TOK2)).body.session.status === "reopened");

// ── 4. Sheet badlo aur re-finalize ────────────────────────────────────────
console.log("\nEdit + re-finalize");
const add = await call(`/sessions/${ID}/sheets/${SH}/elements`, { method: "POST", body: { elements: [textEl(1), textEl(2)] } }, TOK2);
check("naye designs add hue", add.status === 201, add.body);

// height badlo taake price bhi badle
await call(`/sessions/${ID}/sheets/${SH}`, { method: "PATCH", body: { config: { heightIn: 96 } } }, TOK2);

const p2 = await call(`/sessions/${ID}/artifacts/presign`, { method: "POST", body: { orderId, files: [{ name: "sheet.png", format: "png" }] } }, TOK2);
const u2 = p2.body.uploads[0];
await fetch(u2.url, { method: "PUT", headers: { "Content-Type": "image/png" }, body: PNG });

const fin2 = await call(`/sessions/${ID}/finalize`, {
  method: "POST",
  body: { orderId, name: "Edited order", quantity: 3, agreedToTerms: true,
          artifacts: [{ name: u2.name, s3Key: u2.s3Key, format: "png", sizeBytes: PNG.length }] },
}, TOK2);
check("re-finalize → 200 (naya order nahi)", fin2.status === 200, fin2.body);
check("updated: true", fin2.body.updated === true);
check("created: false", fin2.body.created === false);

const item2 = fin2.body.cartItem;
check("WAHI orderId", item2.orderId === orderId);
check("revision 1 → 2", item2.revision === 2, item2.revision);
check("naam update hua", item2.name === "Edited order");
check("quantity update hui", item2.quantity === 3);
check("price badli", item2.totalPriceCents !== price1, { before: price1, after: item2.totalPriceCents });
console.log("    naya price:", item2.totalPriceCents, "cents");

// ── 5. Store server ko wahi ek order dikhe ────────────────────────────────
console.log("\nStore server");
const s2s = await call(`/cart-items/${orderId}`, {}, undefined);
check("bina key 401", s2s.status === 401);
const auth = await call(`/cart-items/${orderId}`, { headers: { Authorization: `Bearer ${KEY}` } });
check("store ko updated price dikhti hai", auth.body.cartItem?.totalPriceCents === item2.totalPriceCents);
check("store ko revision 2 dikhta hai", auth.body.cartItem?.revision === 2);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
