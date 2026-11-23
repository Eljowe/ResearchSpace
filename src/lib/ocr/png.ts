/**
 * Minimal PNG encoder for OCR input (M8-01).
 *
 * tesseract.js accepts an encoded image (`png`, `bmp`, `jpg`, ...) but not raw
 * pixels, and the renderer's raster is raw RGBA. Encoding here keeps the engine
 * free of canvas, of the DOM and of a native image encoder, and gives the Node
 * test the same bytes path the webview uses.
 *
 * The output is an 8-bit greyscale PNG with filter 0 and an uncompressed
 * (stored-block) zlib stream. Compression is deliberately skipped: tesseract
 * binarises the image anyway, and a stored deflate stream is a few lines with
 * no dependency, whereas a real compressor is hundreds. A 2480x3508 page
 * becomes ~8.7 MB, which is small next to the recognition time.
 *
 * Pure: no imports outside `src/lib`.
 */

import type { OcrBitmap } from './types';

const SIGNATURE = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);
const STORED_BLOCK_MAX = 0xffff;

let crcTable: Uint32Array | undefined;

function getCrcTable(): Uint32Array {
  if (crcTable !== undefined) return crcTable;
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) === 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  crcTable = table;
  return table;
}

function crc32(bytes: Uint8Array): number {
  const table = getCrcTable();
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    const value = bytes[i];
    if (value === undefined) break;
    crc = (table[(crc ^ value) & 0xff] ?? 0) ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function adler32(bytes: Uint8Array): number {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length; i += 1) {
    a = (a + (bytes[i] ?? 0)) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}

function writeUint32(target: Uint8Array, offset: number, value: number): void {
  target[offset] = (value >>> 24) & 0xff;
  target[offset + 1] = (value >>> 16) & 0xff;
  target[offset + 2] = (value >>> 8) & 0xff;
  target[offset + 3] = value & 0xff;
}

/** One PNG chunk: length, type, data, CRC over type and data. */
function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  writeUint32(out, 0, data.length);
  for (let i = 0; i < 4; i += 1) {
    out[4 + i] = type.charCodeAt(i) & 0xff;
  }
  out.set(data, 8);
  writeUint32(out, 8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

/**
 * The zlib stream for `raw` (already filter-prefixed scanlines), using stored
 * deflate blocks. `0x7801` is a valid zlib header whose check bits match the
 * documented "no compression" flags.
 */
function zlibStored(raw: Uint8Array): Uint8Array {
  const blocks = Math.max(1, Math.ceil(raw.length / STORED_BLOCK_MAX));
  const out = new Uint8Array(2 + blocks * 5 + raw.length + 4);
  let p = 2;
  out[0] = 0x78;
  out[1] = 0x01;
  for (let block = 0; block < blocks; block += 1) {
    const start = block * STORED_BLOCK_MAX;
    const end = Math.min(raw.length, start + STORED_BLOCK_MAX);
    const length = end - start;
    out[p] = block === blocks - 1 ? 1 : 0;
    out[p + 1] = length & 0xff;
    out[p + 2] = (length >>> 8) & 0xff;
    out[p + 3] = ~length & 0xff;
    out[p + 4] = (~length >>> 8) & 0xff;
    out.set(raw.subarray(start, end), p + 5);
    p += 5 + length;
  }
  writeUint32(out, p, adler32(raw));
  return out;
}

/**
 * Encode RGBA pixels as an 8-bit greyscale PNG.
 *
 * Greyscale uses the Rec. 601 luma weights in integer form, which matches what
 * a canvas `drawImage` to a grey backing store would produce closely enough for
 * OCR. Throws `RangeError` when the bitmap is internally inconsistent; the
 * engine validates callers' bitmaps before reaching here.
 */
export function encodeGrayscalePng(bitmap: OcrBitmap): Uint8Array {
  const { width, height, rgba } = bitmap;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new RangeError(`bitmap size ${width}x${height} is not a positive integer pair`);
  }
  if (rgba.length < width * height * 4) {
    throw new RangeError(`bitmap has ${rgba.length} bytes, expected ${width * height * 4}`);
  }

  const stride = width + 1;
  const raw = new Uint8Array(stride * height);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * stride;
    raw[rowStart] = 0;
    const sourceRow = y * width * 4;
    for (let x = 0; x < width; x += 1) {
      const i = sourceRow + x * 4;
      const r = rgba[i] ?? 0;
      const g = rgba[i + 1] ?? 0;
      const b = rgba[i + 2] ?? 0;
      raw[rowStart + 1 + x] = (77 * r + 150 * g + 29 * b) >> 8;
    }
  }

  const header = new Uint8Array(13);
  writeUint32(header, 0, width);
  writeUint32(header, 4, height);
  header[8] = 8;
  header[9] = 0;
  header[10] = 0;
  header[11] = 0;
  header[12] = 0;

  const parts = [
    SIGNATURE,
    chunk('IHDR', header),
    chunk('IDAT', zlibStored(raw)),
    chunk('IEND', new Uint8Array(0)),
  ];
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const png = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    png.set(part, offset);
    offset += part.length;
  }
  return png;
}
