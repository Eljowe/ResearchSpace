/**
 * The runtime check behind `loadPdfJsHandle` (audit hygiene: no bare cast) and
 * the decoder directory `openDocument` hands pdf.js.
 *
 * `PdfJsHandle` is structural, so the loaded module cannot be proven by its
 * declared type. These cases pin the guard: a real `getDocument` passes, a
 * module that lost it fails, and a non-object fails without throwing. Loading
 * pdf.js itself is not part of this test; the guard is pure.
 *
 * `openDocument` is the other half of the same boundary: pdf.js silently drops
 * a JPX/JBIG2/CCITT image when no `wasmUrl` decoder directory is served, and the
 * page renders blank white, so the forwarded value is pinned here against a
 * mocked pdf.js module.
 */

import { describe, expect, it, vi } from 'vitest';
import { PDFJS_WASM_URL } from '../../../../src/services/pdf/assets';
import { isPdfJsHandle, openDocument } from '../../../../src/services/pdf/render';

const pdfjsMock = vi.hoisted(() => ({
  getDocument: vi.fn(
    (_params: {
      data: Uint8Array;
      wasmUrl?: string;
      isEvalSupported?: boolean;
      enableScripting?: boolean;
    }) => ({
      promise: Promise.resolve({ numPages: 1, getPage: vi.fn(), destroy: vi.fn() }),
    }),
  ),
}));

vi.mock('pdfjs-dist/legacy/build/pdf.mjs', () => ({
  getDocument: pdfjsMock.getDocument,
  GlobalWorkerOptions: { workerSrc: '' },
}));

describe('isPdfJsHandle', () => {
  it('accepts an object whose getDocument is a function', () => {
    expect(isPdfJsHandle({ getDocument: () => undefined })).toBe(true);
    expect(isPdfJsHandle({ getDocument: () => undefined, GlobalWorkerOptions: {} })).toBe(true);
  });

  it('rejects an object without a getDocument function', () => {
    expect(isPdfJsHandle({})).toBe(false);
    expect(isPdfJsHandle({ getDocument: 'not a function' })).toBe(false);
    expect(isPdfJsHandle({ getDocument: null })).toBe(false);
  });

  it.each([null, undefined, 0, 'pdf.js', true])('rejects the non-object %j', (value) => {
    expect(isPdfJsHandle(value)).toBe(false);
  });
});

function firstDocumentParams(): {
  data: Uint8Array;
  wasmUrl?: string;
  isEvalSupported?: boolean;
  enableScripting?: boolean;
} {
  const params = pdfjsMock.getDocument.mock.calls[0]?.[0];
  if (params === undefined) throw new Error('pdf.js getDocument was never called');
  return params;
}

describe('openDocument', () => {
  it("forwards the served decoder directory and the caller's bytes to pdf.js", async () => {
    const bytes = new Uint8Array([0x25, 0x50, 0x44, 0x46]);

    await openDocument(bytes);

    expect(pdfjsMock.getDocument).toHaveBeenCalledTimes(1);
    const params = firstDocumentParams();
    expect(params.wasmUrl).toBe(PDFJS_WASM_URL);
    // Identity, not a copy: pdf.js may transfer the buffer it is handed.
    expect(params.data).toBe(bytes);
  });

  it('opens the reader path with PDF scripting and eval off (GHSA-hq66-cqwq-w95j)', async () => {
    await openDocument(new Uint8Array([0x25, 0x50, 0x44, 0x46]));

    const params = firstDocumentParams();
    expect(params.enableScripting).toBe(false);
    expect(params.isEvalSupported).toBe(false);
  });
});

describe('PDFJS_WASM_URL', () => {
  it('is an absolute same-origin path to the synced decoder directory', () => {
    // `scripts/sync-pdfjs-assets.mjs` copies pdf.js's wasm files to
    // `public/pdfjs/wasm/`, which Vite serves in dev and into `dist/` for the
    // bundle; a relative value would resolve against the document instead.
    expect(PDFJS_WASM_URL).toBe('/pdfjs/wasm/');
    expect(PDFJS_WASM_URL.startsWith('/')).toBe(true);
    expect(PDFJS_WASM_URL.endsWith('/')).toBe(true);
    expect(/^[a-z][a-z0-9+.-]*:/i.test(PDFJS_WASM_URL)).toBe(false);
  });
});
