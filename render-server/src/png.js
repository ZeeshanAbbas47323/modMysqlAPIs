import { createDeflate } from "node:zlib";
import { PassThrough } from "node:stream";

// PNG writer for sheets far larger than any single buffer.
//
// A 22.5x240in sheet at 300 DPI is 486 megapixels — 1.9 GB of RGBA. So the
// image is produced in horizontal bands and the scanlines are pushed through a
// deflate stream as they are drawn, framed as a series of IDAT chunks. The
// finished file never exists in memory; it goes straight out to storage.
//
// This mirrors lib/export/pngStream.ts in the builder, so a sheet rendered here
// is laid out exactly as the browser would have laid it out.

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(bytes, seed = 0xffffffff) {
  let c = seed;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return c >>> 0;
}

function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 4, "ascii");
  data.copy(out, 8);
  // >>> 0: the XOR produces a signed int, which writeUInt32BE rejects.
  out.writeUInt32BE((crc32(out.subarray(4, 8 + data.length)) ^ 0xffffffff) >>> 0, 8 + data.length);
  return out;
}

const IDAT = Buffer.from("IDAT", "ascii");

/** Frame one block of compressed bytes as its own IDAT chunk. */
function idatChunk(data) {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(data.length, 0);
  IDAT.copy(header, 4);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE((crc32(data, crc32(IDAT)) ^ 0xffffffff) >>> 0, 0);
  return [header, data, crc];
}

function ihdr(width, height) {
  const d = Buffer.alloc(13);
  d.writeUInt32BE(width, 0);
  d.writeUInt32BE(height, 4);
  d[8] = 8; // bit depth
  d[9] = 6; // RGBA
  return chunk("IHDR", d);
}

/**
 * Print resolution. Without pHYs every reader assumes 96 DPI and the sheet
 * prints at the wrong physical size, however correct the pixels are.
 */
function phys(dpi) {
  const ppm = Math.round(dpi / 0.0254);
  const d = Buffer.alloc(9);
  d.writeUInt32BE(ppm, 0);
  d.writeUInt32BE(ppm, 4);
  d[8] = 1; // unit: metres
  return chunk("pHYs", d);
}

/**
 * Open a PNG stream.
 *
 * Returns the readable side (hand it to the storage upload) plus `writeRows`,
 * which takes raw RGBA scanlines for the next rows of the image, and `finish`.
 */
export function createPngStream({ width, height, dpi }) {
  const out = new PassThrough();
  const deflate = createDeflate({ level: 6 });
  let bytesWritten = 0;
  const emit = (buf) => {
    bytesWritten += buf.length;
    out.write(buf);
  };

  emit(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  emit(ihdr(width, height));
  emit(phys(dpi));

  deflate.on("data", (block) => {
    for (const part of idatChunk(block)) emit(part);
  });

  const done = new Promise((resolve, reject) => {
    deflate.on("end", () => {
      emit(chunk("IEND", Buffer.alloc(0)));
      out.end();
      resolve();
    });
    deflate.on("error", reject);
    out.on("error", reject);
  });

  const stride = width * 4;

  return {
    stream: out,
    /**
     * `rgba` holds `rows` scanlines with no filter bytes; this adds the PNG
     * filter byte (0 = None) in front of each one.
     */
    async writeRows(rgba, rows) {
      const block = Buffer.alloc(rows * (stride + 1));
      for (let r = 0; r < rows; r++) {
        // filter byte is already 0 from the allocation
        rgba.copy(block, r * (stride + 1) + 1, r * stride, (r + 1) * stride);
      }
      if (!deflate.write(block)) {
        await new Promise((resolve) => deflate.once("drain", resolve));
      }
    },
    async finish() {
      deflate.end();
      await done;
      return bytesWritten;
    },
  };
}
