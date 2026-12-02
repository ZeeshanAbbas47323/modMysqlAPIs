import { createCanvas } from "@napi-rs/canvas";
import { assertConfigured, config } from "./config.js";
import { missingCoreFamilies, registerFonts } from "./fonts.js";
import { deleteObject, getObject, ping, putObject } from "./storage.js";
import { createPngStream } from "./png.js";

// Proves the machine can do the job, before any real order depends on it:
// fonts resolve, storage round-trips, and a banded PNG encodes correctly.
//
//   node src/selftest.js

const results = [];
const check = async (name, fn) => {
  try {
    const detail = await fn();
    results.push([true, name, detail ?? ""]);
  } catch (err) {
    results.push([false, name, err.message]);
  }
};

await check("config", () => {
  assertConfigured();
  return `app=${config.appOrigin} zone=${config.storage.zone} concurrency=${config.concurrency}`;
});

await check("fonts load", () => {
  const n = registerFonts();
  if (n === 0) throw new Error(`no fonts found in ${config.fontsDir}`);
  return `${n} families registered`;
});

// A font Skia cannot resolve is substituted silently, which would print the
// wrong typeface on real orders — so check the ones the builder assumes exist.
await check("core families resolve", () => {
  const missing = missingCoreFamilies();
  if (missing.length) throw new Error(`not registered: ${missing.join(", ")}`);
  return "Arial, Impact, Helvetica";
});

await check("storage reachable", async () => {
  await ping();
  return `${config.storage.host}/${config.storage.zone}`;
});

await check("storage round-trip", async () => {
  const key = `_selftest/${Date.now()}.bin`;
  const body = Buffer.from("render worker self-test");
  await putObject(key, body, "application/octet-stream");
  const back = await getObject(key);
  if (!back.equals(body)) throw new Error("bytes came back different");
  await deleteObject(key);
  return "put, get, delete";
});

await check("banded PNG encode", async () => {
  // Small, but it exercises the real path: bands, filter bytes, IDAT framing.
  const width = 1200;
  const height = 900;
  const png = createPngStream({ width, height, dpi: 300 });
  const parts = [];
  png.stream.on("data", (c) => parts.push(c));
  const closed = new Promise((r) => png.stream.on("end", r));

  const bandRows = 300;
  const canvas = createCanvas(width, bandRows);
  for (let top = 0; top < height; top += bandRows) {
    const ctx = canvas.getContext("2d");
    ctx.clearRect(0, 0, width, bandRows);
    ctx.fillStyle = "#c2e105";
    ctx.fillRect(0, 0, width, bandRows / 2);
    ctx.fillStyle = "#000";
    ctx.font = "bold 90px Arial";
    ctx.fillText("GANG SHEET", 40, 200);
    const d = ctx.getImageData(0, 0, width, bandRows).data;
    await png.writeRows(Buffer.from(d.buffer, d.byteOffset, d.byteLength), bandRows);
  }
  const size = await png.finish();
  png.stream.resume();
  await closed;

  const file = Buffer.concat(parts);
  if (file.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a") throw new Error("bad signature");

  // Walk the chunks rather than guessing offsets, and read the DPI back out:
  // a file whose pHYs is wrong prints at the wrong physical size however
  // correct its pixels are.
  let dpiBack = null;
  let sawIend = false;
  for (let i = 8; i + 12 <= file.length; ) {
    const len = file.readUInt32BE(i);
    const type = file.toString("ascii", i + 4, i + 8);
    if (type === "pHYs") dpiBack = Math.round(file.readUInt32BE(i + 8) * 0.0254);
    if (type === "IEND") sawIend = true;
    i += 12 + len;
  }
  if (dpiBack === null) throw new Error("pHYs (DPI) chunk missing");
  if (dpiBack !== 300) throw new Error(`pHYs says ${dpiBack} DPI, expected 300`);
  if (!sawIend) throw new Error("IEND missing");
  return `${(size / 1024).toFixed(0)} KB, ${width}x${height}, ${dpiBack} DPI verified`;
});

await check("throughput to storage", async () => {
  const key = `_selftest/speed-${Date.now()}.bin`;
  const mb = 20;
  const body = Buffer.alloc(mb * 1024 * 1024, 7);
  const t = Date.now();
  await putObject(key, body, "application/octet-stream");
  const secs = (Date.now() - t) / 1000;
  await deleteObject(key);
  return `${(mb / secs).toFixed(1)} MB/s (${mb} MB test)`;
});

let failed = 0;
for (const [okFlag, name, detail] of results) {
  if (!okFlag) failed++;
  console.log(`${okFlag ? "ok  " : "FAIL"}  ${name.padEnd(24)} ${detail}`);
}
console.log(failed === 0 ? "\nAll checks passed." : `\n${failed} check(s) failed.`);
process.exit(failed === 0 ? 0 : 1);
