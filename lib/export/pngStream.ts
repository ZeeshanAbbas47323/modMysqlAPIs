import pako from "pako";
import type { DeflateRequest, DeflateResponse } from "../../workers/pngDeflate.worker";
import { drawHeader, headerHeightPx, headerTextFor } from "./header";
import { physChunk } from "./pngDpi";
import { elementAABB } from "../units";
import {
  drawElement,
  loadAssetImages,
  outputPixelSize,
} from "./render";
import {
  ExportError,
  type ExportContext,
  type ProgressCallback,
} from "./types";

// Browsers cap a single <canvas> at ~32767px per side, so a full-resolution
// gang sheet (e.g. 22.5"×264" @300DPI = 6750×79200px) can't be rendered in one
// canvas. This module renders the sheet in horizontal bands and stream-encodes
// them into ONE full-resolution PNG — we never hold a canvas (or RGBA buffer)
// larger than a single band, and never hold the finished file in the JS heap.

const MAX_SIDE = 32767;
/** Hard ceiling on total output pixels (memory/time guard). ~1.6 GP. */
const MAX_TOTAL_PIXELS = 1_600_000_000;
/** Target band area in pixels (keeps each band's RGBA buffer ~110MB max). */
const BAND_AREA = 27_000_000;
/** Rows are handed to the compressor in blocks of roughly this many bytes. */
const BLOCK_BYTES = 4 << 20;

/** Whether a PNG of this size can be produced (tall sheets are streamed). */
export function validatePngOutput(width: number, height: number): void {
  if (width > MAX_SIDE) {
    throw new ExportError(
      `Output width of ${width}px exceeds the ${MAX_SIDE}px limit.`,
      "Lower the export DPI."
    );
  }
  if (width * height > MAX_TOTAL_PIXELS) {
    throw new ExportError(
      `Output of ${width} × ${height}px is too large to export in the browser.`,
      "Lower the export DPI or split the design across more sheets."
    );
  }
}

// ---- PNG chunk helpers ----------------------------------------------------
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

/** Resumable CRC-32, so a chunk's checksum can span buffers we never join. */
function crc32(bytes: Uint8Array, seed = 0xffffffff): number {
  let c = seed;
  for (let i = 0; i < bytes.length; i++) {
    c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return c >>> 0;
}

function chunk(type: string, data: Uint8Array): Bytes {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  const crcInput = out.subarray(4, 8 + data.length);
  view.setUint32(8 + data.length, crc32(crcInput) ^ 0xffffffff);
  return out;
}

/** Byte arrays we allocate ourselves are ArrayBuffer-backed, which is what
 *  Blob and the compression streams accept. */
type Bytes = Uint8Array<ArrayBuffer>;

const IDAT_TYPE = new Uint8Array([0x49, 0x44, 0x41, 0x54]); // "IDAT"

/**
 * Frame one block of compressed bytes as its own IDAT chunk.
 *
 * PNG allows any number of IDAT chunks and decoders concatenate them, so each
 * piece the compressor emits is written straight into the Blob's parts list.
 * The finished file therefore never exists as a single JS buffer — assembling
 * it that way meant three redundant full-size copies live at once, which is
 * what turned a large export into minutes of swapping.
 */
function idatParts(data: Bytes): Bytes[] {
  const header = new Uint8Array(8);
  const hv = new DataView(header.buffer);
  hv.setUint32(0, data.length);
  header.set(IDAT_TYPE, 4);
  const crc = new Uint8Array(4);
  new DataView(crc.buffer).setUint32(
    0,
    crc32(data, crc32(IDAT_TYPE)) ^ 0xffffffff
  );
  return [header, data, crc];
}

function ihdr(width: number, height: number): Bytes {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8; // bit depth
  d[9] = 6; // color type RGBA
  d[10] = 0; // compression
  d[11] = 0; // filter
  d[12] = 0; // interlace
  return chunk("IHDR", d);
}

const yieldToUi = () => new Promise<void>((r) => setTimeout(r, 0));

// ---- deflate ---------------------------------------------------------------

interface Deflater {
  write(block: Bytes): Promise<void>;
  finish(): Promise<void>;
}

/**
 * The browser's native zlib, which compresses ~5× faster than the JS
 * implementation at the same level and produces the same size of output.
 * pako remains the fallback for browsers without CompressionStream
 * (Safari below 16.4).
 */
function nativeDeflater(onChunk: (bytes: Bytes) => void): Deflater | null {
  if (typeof CompressionStream === "undefined") return null;
  const cs = new CompressionStream("deflate");
  const writer = cs.writable.getWriter();
  const reader = cs.readable.getReader();
  const draining = (async () => {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      onChunk(value as Bytes);
    }
  })();
  return {
    async write(block) {
      // Respect backpressure so the compressor is never handed more than it
      // can hold — otherwise the queued blocks are exactly the memory we set
      // out to stop allocating.
      await writer.ready;
      await writer.write(block);
    },
    async finish() {
      await writer.close();
      await draining;
    },
  };
}

/**
 * The same native compressor, running in a worker so it overlaps with
 * rasterisation instead of taking turns with it on the main thread. Purely a
 * scheduling change: identical bytes go in and come out.
 *
 * Returns null when workers are unavailable, so the inline path still applies.
 */
function workerDeflater(onChunk: (bytes: Bytes) => void): Deflater | null {
  if (typeof Worker === "undefined") return null;
  let worker: Worker;
  try {
    worker = new Worker(new URL("../../workers/pngDeflate.worker.ts", import.meta.url));
  } catch {
    return null;
  }

  /** Blocks sent but not yet consumed; caps how much sits in the message queue. */
  const MAX_IN_FLIGHT = 6;
  let inFlight = 0;
  let failure: string | null = null;
  let releaseAck: (() => void) | null = null;
  let finished: (() => void) | null = null;
  const done = new Promise<void>((r) => {
    finished = r;
  });

  worker.onmessage = (e: MessageEvent<DeflateResponse>) => {
    const msg = e.data;
    if (msg.kind === "chunk") onChunk(new Uint8Array(msg.buffer) as Bytes);
    else if (msg.kind === "ack") {
      inFlight--;
      releaseAck?.();
      releaseAck = null;
    } else if (msg.kind === "error") {
      failure = msg.message;
      releaseAck?.();
      finished?.();
    } else if (msg.kind === "done") finished?.();
  };
  worker.onerror = () => {
    failure = "The PNG compressor worker failed.";
    releaseAck?.();
    finished?.();
  };

  const send = (msg: DeflateRequest, transfer: Transferable[] = []) =>
    worker.postMessage(msg, transfer);

  return {
    async write(block) {
      if (failure) throw new ExportError(failure);
      while (inFlight >= MAX_IN_FLIGHT && !failure) {
        await new Promise<void>((r) => {
          releaseAck = r;
        });
      }
      inFlight++;
      // Transferred, not copied — the block leaves this thread entirely.
      send({ kind: "block", buffer: block.buffer }, [block.buffer]);
    },
    async finish() {
      send({ kind: "end" });
      await done;
      worker.terminate();
      if (failure) throw new ExportError(failure);
    },
  };
}

function pakoDeflater(onChunk: (bytes: Bytes) => void): Deflater {
  const d = new pako.Deflate({ level: 6 });
  // onData fires per output block, so the compressed file is emitted as it is
  // produced rather than accumulated and concatenated at the end.
  d.onData = (b) => onChunk(b as Bytes);
  d.onEnd = () => {};
  return {
    async write(block) {
      d.push(block, false);
    },
    async finish() {
      d.push(new Uint8Array(0), true);
      if (d.err) throw new ExportError("Failed to compress the PNG.");
    },
  };
}

/**
 * Export a sheet as a single full-resolution PNG, regardless of height, by
 * tiling the render and streaming scanlines through a deflate stream.
 */
export async function exportLargePng(
  ctx2: ExportContext,
  dpi: number,
  includeBackground: boolean,
  onProgress?: ProgressCallback
): Promise<Blob> {
  const { elements, assets, sheet } = ctx2;
  // Use the sheet's own width — products print on different rolls.
  const { width, height: sheetHeight } = outputPixelSize(
    sheet.widthIn,
    sheet.heightIn,
    dpi
  );
  // The identification strip sits above the sheet, so the file is taller than
  // the sheet while the printable area below keeps its exact ordered size.
  const headerText = headerTextFor(ctx2);
  const headerPx = headerHeightPx(sheet.widthIn, dpi, headerText);
  const height = sheetHeight + headerPx;
  validatePngOutput(width, height);

  onProgress?.("preparing", 0);
  const visible = elements.filter((e) => e.visible);
  const images = await loadAssetImages(
    assets,
    new Set(visible.filter((e) => e.type === "image").map((e) => e.assetId)),
    (loaded, total) => onProgress?.("preparing", (loaded / Math.max(1, total)) * 15)
  );

  // pre-compute each element's pixel AABB so bands only draw what they touch
  const boxes = visible.map((e) => {
    const b = elementAABB(e);
    return { el: e, top: b.top * dpi, bottom: b.bottom * dpi };
  });

  const bandRows = Math.max(256, Math.min(MAX_SIDE, Math.floor(BAND_AREA / width)));
  const stride = width * 4;
  const rowBytes = 1 + stride; // filter byte + one scanline
  const rowsPerBlock = Math.max(1, Math.floor(BLOCK_BYTES / rowBytes));

  const parts: BlobPart[] = [
    new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
    ihdr(width, height),
    // physChunk allocates its own buffer; the cast is only about the generic.
    physChunk(dpi) as Bytes, // print resolution — readers assume 96 DPI without it
  ];
  const collect = (bytes: Bytes) => parts.push(...idatParts(bytes));
  const deflate =
    workerDeflater(collect) ?? nativeDeflater(collect) ?? pakoDeflater(collect);

  // reusable band canvas (full width × bandRows)
  const canvas = document.createElement("canvas");
  canvas.width = width;
  const bg = includeBackground ? sheet.background : null;

  // The identification strip is emitted as extra scanlines BEFORE the sheet's
  // own rows. Prepending it this way — rather than offsetting the artwork on
  // the canvas — is what keeps the sheet byte-identical: a canvas translate,
  // even by a whole number of pixels, perturbs Skia's sampling and shifts a
  // handful of pixels. Below this point the band geometry is exactly what it
  // was before the strip existed.
  if (headerPx > 0) {
    canvas.height = headerPx;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) {
      throw new ExportError("The browser refused to allocate the export canvas.");
    }
    ctx.clearRect(0, 0, width, headerPx);
    drawHeader(ctx, headerText, sheet.widthIn, dpi);
    const data = ctx.getImageData(0, 0, width, headerPx).data;
    for (let r = 0; r < headerPx; r += rowsPerBlock) {
      const rows = Math.min(rowsPerBlock, headerPx - r);
      const block = new Uint8Array(rows * rowBytes);
      for (let i = 0; i < rows; i++) {
        block.set(
          data.subarray((r + i) * stride, (r + i + 1) * stride),
          i * rowBytes + 1
        );
      }
      await deflate.write(block);
    }
  }

  for (let bandTop = 0; bandTop < sheetHeight; bandTop += bandRows) {
    const bandH = Math.min(bandRows, sheetHeight - bandTop);
    const bandBottom = bandTop + bandH;
    const hits = boxes.filter(
      ({ top, bottom }) => bottom > bandTop && top < bandBottom
    );

    // A band no element reaches is transparent, so its scanlines are already
    // known — skip the canvas entirely rather than clearing, reading back and
    // compressing 100MB of zeroes. Only valid with no background fill, and not
    // for the band carrying the sheet label.
    const blank = hits.length === 0 && !bg;

    if (blank) {
      for (let r = 0; r < bandH; r += rowsPerBlock) {
        const rows = Math.min(rowsPerBlock, bandH - r);
        // Fresh allocation per block: the compressor may still hold the
        // previous one, so buffers handed to it are never reused.
        await deflate.write(new Uint8Array(rows * rowBytes));
      }
    } else {
      canvas.height = bandH;
      // willReadFrequently keeps this canvas on the CPU rasteriser, and that is
      // load-bearing for correctness, not just for readback speed: an
      // accelerated canvas stores premultiplied alpha at 8 bits, so reading it
      // back changes pixels — measured at 6% of channels (max delta 255) for
      // elements with opacity < 1. Print output must not depend on the GPU, so
      // this stays even though it makes rasterising scale with item count.
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      if (!ctx) {
        throw new ExportError("The browser refused to allocate the export canvas.");
      }
      ctx.clearRect(0, 0, width, bandH);
      if (bg) {
        ctx.fillStyle = bg;
        ctx.fillRect(0, 0, width, bandH);
      }
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = "high";
      ctx.save();
      ctx.translate(0, -bandTop); // map this band's top to canvas y=0
      for (const { el } of hits) {
        drawElement(ctx, el, dpi, images);
      }
      ctx.restore();

      const data = ctx.getImageData(0, 0, width, bandH).data;
      for (let r = 0; r < bandH; r += rowsPerBlock) {
        const rows = Math.min(rowsPerBlock, bandH - r);
        const block = new Uint8Array(rows * rowBytes);
        for (let i = 0; i < rows; i++) {
          // filter byte stays 0 (None); the row follows it
          block.set(
            data.subarray((r + i) * stride, (r + i + 1) * stride),
            i * rowBytes + 1
          );
        }
        await deflate.write(block);
      }
    }

    onProgress?.("rendering", 15 + (bandBottom / sheetHeight) * 70);
    await yieldToUi();
  }

  await deflate.finish();
  onProgress?.("encoding", 90);

  parts.push(chunk("IEND", new Uint8Array(0)));
  onProgress?.("encoding", 100);
  // Assembled by the Blob itself — the bytes go to its (off-heap, possibly
  // disk-backed) store without ever being joined into one JS array.
  return new Blob(parts, { type: "image/png" });
}
