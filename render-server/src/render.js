import { createCanvas, loadImage } from "@napi-rs/canvas";
import { getObject, putObject } from "./storage.js";
import { createPngStream } from "./png.js";

// Rasterising a gang sheet.
//
// The element maths is a deliberate mirror of lib/export/render.ts in the
// builder: same centre-origin transform, same rotation/flip order, same text
// metrics. A sheet has to come out of this server looking like the preview the
// shopper approved, so this file should be changed in step with that one.

/** Keep one band's RGBA buffer to about 110 MB. */
const BAND_AREA = 27_000_000;
/** Identification strip geometry — matches lib/export/header.ts. */
const STRIP_FRACTION = 0.04;
const FONT_FRACTION = 0.021;
const SIDE_MARGIN_FRACTION = 0.02;

const headerHeightIn = (widthIn, text) => (text?.trim() ? widthIn * STRIP_FRACTION : 0);

function drawText(ctx, el, dpi) {
  const pxPerPt = dpi / 72;
  const fontPx = el.fontSize * pxPerPt;
  ctx.font = `${el.italic ? "italic " : ""}${el.fontWeight} ${fontPx}px "${el.fontFamily}"`;
  ctx.textAlign = el.align === "left" ? "left" : el.align === "right" ? "right" : "center";
  ctx.textBaseline = "middle";

  const lines = String(el.text ?? "").split("\n");
  const lineH = fontPx * el.lineHeight;
  const totalH = lineH * lines.length;
  const halfW = (el.widthIn / 2) * dpi;
  const startX = el.align === "left" ? -halfW : el.align === "right" ? halfW : 0;

  lines.forEach((line, i) => {
    const y = -totalH / 2 + lineH * (i + 0.5);
    if (el.outlineWidth > 0) {
      ctx.lineWidth = el.outlineWidth * pxPerPt;
      ctx.strokeStyle = el.outlineColor;
      ctx.lineJoin = "round";
      ctx.strokeText(line, startX, y);
    }
    ctx.fillStyle = el.color;
    ctx.fillText(line, startX, y);
    if (el.underline) {
      const w = ctx.measureText(line).width;
      const ux = el.align === "left" ? startX : el.align === "right" ? startX - w : -w / 2;
      ctx.fillRect(ux, y + fontPx * 0.34, w, Math.max(1, fontPx * 0.06));
    }
  });
}

function drawElement(ctx, el, dpi, images) {
  ctx.save();
  ctx.translate(el.x * dpi, el.y * dpi);
  ctx.rotate((el.rotation * Math.PI) / 180);
  ctx.scale(el.flipX ? -1 : 1, el.flipY ? -1 : 1);
  ctx.globalAlpha = el.opacity;
  if (el.type === "text") {
    drawText(ctx, el, dpi);
  } else {
    const img = images.get(el.assetId);
    if (img) {
      ctx.drawImage(
        img,
        (-el.widthIn / 2) * dpi,
        (-el.heightIn / 2) * dpi,
        el.widthIn * dpi,
        el.heightIn * dpi
      );
    }
  }
  ctx.restore();
}

/** Axis-aligned bounds of a rotated element, in inches. */
function elementAABB(el) {
  const rad = (el.rotation * Math.PI) / 180;
  const cos = Math.abs(Math.cos(rad));
  const sin = Math.abs(Math.sin(rad));
  const halfW = (el.widthIn * cos + el.heightIn * sin) / 2;
  const halfH = (el.widthIn * sin + el.heightIn * cos) / 2;
  return { top: el.y - halfH, bottom: el.y + halfH };
}

function drawHeader(ctx, text, widthIn, dpi) {
  const label = text?.trim();
  if (!label) return;
  const widthPx = widthIn * dpi;
  const stripPx = Math.round(headerHeightIn(widthIn, label) * dpi);
  const maxTextWidth = widthPx * (1 - SIDE_MARGIN_FRACTION * 2);

  ctx.save();
  ctx.globalAlpha = 1;
  ctx.fillStyle = "#000000";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";

  let fontPx = Math.max(10, Math.round(widthPx * FONT_FRACTION));
  ctx.font = `bold ${fontPx}px Arial`;
  const measured = ctx.measureText(label).width;
  // Shrink rather than overflow: a clipped order number identifies nothing.
  if (measured > maxTextWidth) {
    fontPx = Math.max(10, Math.floor(fontPx * (maxTextWidth / measured)));
    ctx.font = `bold ${fontPx}px Arial`;
  }
  ctx.fillText(label, Math.round(widthPx / 2), Math.round(stripPx / 2));
  ctx.restore();
}

/** PNG chunks that decide how the image looks. Everything else is metadata. */
const PNG_STRUCTURAL = new Set(["IHDR", "PLTE", "tRNS", "IDAT", "IEND"]);
const PNG_COLOUR = new Set(["gAMA", "cHRM", "sRGB", "iCCP"]);

/**
 * Rebuild a PNG with only the chunks named in `keep`.
 *
 * Decoders are supposed to skip ancillary chunks they do not recognise, and
 * browsers do. This one does not: a PNG carrying C2PA Content Credentials — a
 * `caBX` chunk, which Photoshop, Firefly and Canva all add now — makes it give
 * up and report "Invalid SVG image", because it falls through to the SVG
 * parser. That is ordinary customer artwork, so it has to be handled rather
 * than rejected.
 *
 * Returns null when the bytes are not a PNG, or when there is nothing to drop.
 */
function stripPngChunks(buf, keep) {
  const SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  if (buf.length < 8 || !buf.subarray(0, 8).equals(SIG)) return null;

  const parts = [buf.subarray(0, 8)];
  let dropped = 0;
  let i = 8;
  while (i + 12 <= buf.length) {
    const len = buf.readUInt32BE(i);
    const type = buf.toString("ascii", i + 4, i + 8);
    const end = i + 12 + len;
    if (end > buf.length) return null; // truncated; leave it to the decoder
    if (keep.has(type)) parts.push(buf.subarray(i, end));
    else dropped++;
    if (type === "IEND") break;
    i = end;
  }
  return dropped > 0 ? Buffer.concat(parts) : null;
}

/**
 * Decode one asset, working around decoders that reject metadata they could
 * have ignored. The original bytes are tried first, so a normal image costs
 * nothing extra.
 */
async function decodeImage(bytes, assetId) {
  try {
    return await loadImage(bytes);
  } catch (first) {
    // Drop metadata but keep the chunks that affect colour.
    const keepColour = new Set([...PNG_STRUCTURAL, ...PNG_COLOUR]);
    for (const keep of [keepColour, PNG_STRUCTURAL]) {
      const retry = stripPngChunks(bytes, keep);
      if (!retry) continue;
      try {
        return await loadImage(retry);
      } catch {
        // try the next, stricter pass
      }
    }
    throw new Error(
      `asset "${assetId}" could not be decoded (${bytes.length} bytes): ${first.message}`
    );
  }
}

/** Fetch every image the sheet references, once. */
async function loadAssets(payload, needed) {
  const images = new Map();
  const wanted = payload.assets.filter((a) => needed.has(a.id));
  await Promise.all(
    wanted.map(async (asset) => {
      let bytes;
      try {
        bytes = await getObject(asset.s3Key);
      } catch (err) {
        throw new Error(`asset "${asset.id}" could not be read from storage: ${err.message}`);
      }
      images.set(asset.id, await decodeImage(bytes, asset.id));
    })
  );
  return images;
}

/** Render one sheet straight into storage, returning the artifact record. */
async function renderSheet(payload, sheet, key, onProgress) {
  const dpi = payload.dpi;
  const width = Math.round(sheet.widthIn * dpi);
  const sheetHeight = Math.round(sheet.heightIn * dpi);
  const headerPx = Math.round(headerHeightIn(sheet.widthIn, sheet.header) * dpi);
  const height = sheetHeight + headerPx;

  const visible = sheet.elements.filter((e) => e.visible);
  const needed = new Set(visible.filter((e) => e.type === "image").map((e) => e.assetId));
  const images = await loadAssets(payload, needed);

  const boxes = visible.map((el) => {
    const b = elementAABB(el);
    return { el, top: b.top * dpi, bottom: b.bottom * dpi };
  });

  const png = createPngStream({ width, height, dpi });
  const bg = payload.includeBackground ? sheet.background : null;

  // Upload runs concurrently with the render: bytes leave as they are produced.
  const upload = putObject(key, png.stream, "image/png");

  const bandRows = Math.max(256, Math.floor(BAND_AREA / width));
  const canvas = createCanvas(width, Math.min(bandRows, Math.max(headerPx, 1)));

  // The strip is emitted as extra scanlines before the sheet's own rows, so the
  // sheet below it is untouched by the fact that a strip exists at all.
  if (headerPx > 0) {
    canvas.height = headerPx;
    const ctx = canvas.getContext("2d");
    ctx.clearRect(0, 0, width, headerPx);
    drawHeader(ctx, sheet.header, sheet.widthIn, dpi);
    const data = ctx.getImageData(0, 0, width, headerPx).data;
    await png.writeRows(Buffer.from(data.buffer, data.byteOffset, data.byteLength), headerPx);
  }

  for (let bandTop = 0; bandTop < sheetHeight; bandTop += bandRows) {
    const bandH = Math.min(bandRows, sheetHeight - bandTop);
    const bandBottom = bandTop + bandH;
    canvas.height = bandH;
    const ctx = canvas.getContext("2d");
    ctx.clearRect(0, 0, width, bandH);
    if (bg) {
      ctx.fillStyle = bg;
      ctx.fillRect(0, 0, width, bandH);
    }
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.save();
    ctx.translate(0, -bandTop);
    for (const { el, top, bottom } of boxes) {
      if (bottom <= bandTop || top >= bandBottom) continue;
      drawElement(ctx, el, dpi, images);
    }
    ctx.restore();

    const data = ctx.getImageData(0, 0, width, bandH).data;
    await png.writeRows(Buffer.from(data.buffer, data.byteOffset, data.byteLength), bandH);
    onProgress?.(bandBottom / sheetHeight);
  }

  const sizeBytes = await png.finish();
  await upload;

  return { name: key.split("/").pop(), format: "png", s3Key: key, sizeBytes };
}

/**
 * Render every sheet in a job. Files land under the order's own storage prefix,
 * which is what the app hands back to the shopper as a download link.
 */
export async function renderJob(payload, onProgress) {
  if (payload.formats.includes("pdf")) {
    throw new Error("unsupported: PDF rendering is not implemented on the server yet");
  }
  const artifacts = [];
  // The app decides where files land, because only it knows the prefix its
  // finalize step will accept. Older payloads carried no prefix.
  const prefix = payload.prefix || `renders/${payload.orderId}`;
  const total = payload.sheets.length;

  for (let i = 0; i < total; i++) {
    const sheet = payload.sheets[i];
    const name = total > 1 ? `${payload.name}-sheet-${i + 1}.png` : `${payload.name}.png`;
    const key = `${prefix}/${name}`;
    const artifact = await renderSheet(payload, sheet, key, (fraction) => {
      onProgress?.(Math.round(((i + fraction) / total) * 100), `rendering sheet ${i + 1}/${total}`);
    });
    artifacts.push(artifact);
  }
  return artifacts;
}
