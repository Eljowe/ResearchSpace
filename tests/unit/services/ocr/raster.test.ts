/**
 * The OCR rasteriser's document open (M8-03).
 *
 * pdf.js transfers the `data` buffer to its worker, detaching the caller's
 * view. The reader keeps one byte array for the session and runs OCR again
 * after a cancelled or failed pass, so the rasteriser must open a copy. The
 * fake handle detaches exactly as pdf.js does.
 */

import { describe, expect, it } from 'vitest';
import type { PdfJsHandle, PdfTextDocument } from '../../../../src/services/pdf/extract';
import { createPdfRasteriser } from '../../../../src/services/ocr/raster';

function rasterDocument(): PdfTextDocument {
  return {
    numPages: 1,
    getPage: () => Promise.reject(new Error('no page is rendered in this test')),
    destroy: () => Promise.resolve(),
  };
}

function detachingHandle(seen: number[]): PdfJsHandle {
  return {
    getDocument(params) {
      // Capture the size at call time: pdf.js detaches the buffer below.
      seen.push(params.data.byteLength);
      // What pdf.js's worker transport does to the buffer it is handed.
      structuredClone(params.data, { transfer: [params.data.buffer] });
      return { promise: Promise.resolve(rasterDocument()) };
    },
  };
}

describe('createPdfRasteriser', () => {
  it('keeps the caller bytes usable across OCR runs', async () => {
    const seen: number[] = [];
    const handle = detachingHandle(seen);
    const bytes = new Uint8Array([0x25, 0x50, 0x44, 0x46]);

    const first = await createPdfRasteriser({ bytes, pdfjs: handle });
    await first.dispose();
    const second = await createPdfRasteriser({ bytes, pdfjs: handle });
    await second.dispose();

    // A second run must still hand pdf.js non-empty bytes.
    expect(seen).toEqual([4, 4]);
    expect(bytes.byteLength).toBe(4);
  });
});
