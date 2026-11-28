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
import {
  isPdfJsHandle,
  openDocument,
  renderPageToCanvas,
  type PdfDocument,
} from '../../../../src/services/pdf/render';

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

describe('renderPageToCanvas', () => {
  interface Deferred {
    promise: Promise<void>;
    resolve(): void;
    reject(reason: unknown): void;
  }

  function deferred(): Deferred {
    let resolve!: () => void;
    let reject!: (reason: unknown) => void;
    const promise = new Promise<void>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  function flush(): Promise<void> {
    return new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
  }

  function fakeCanvas(width = 3, height = 4): HTMLCanvasElement {
    return {
      width,
      height,
      getContext: () => ({}),
    } as unknown as HTMLCanvasElement;
  }

  function fakeDocument(render: unknown): PdfDocument {
    const page = { getViewport: () => ({ width: 100, height: 200 }), render };
    // The render seam only touches getPage, getViewport and render.
    return { numPages: 1, getPage: () => Promise.resolve(page) } as unknown as PdfDocument;
  }

  it('queues a render until the cancelled one on the same canvas settles', async () => {
    const first = deferred();
    const second = deferred();
    const calls: number[] = [];
    const render = (): unknown => {
      calls.push(calls.length + 1);
      const run = calls.length === 1 ? first : second;
      return { promise: run.promise, cancel: () => undefined };
    };
    const canvas = fakeCanvas();
    const doc = fakeDocument(render);

    const controller = new AbortController();
    const run1 = renderPageToCanvas(doc, 1, canvas, 1, { signal: controller.signal });
    await flush();
    expect(calls).toEqual([1]);

    // A rapid zoom starts the next render before the first task settles.
    const run2 = renderPageToCanvas(doc, 1, canvas, 2);
    await flush();
    expect(calls).toEqual([1]);

    controller.abort();
    first.reject(new Error('cancelled'));
    await expect(run1).resolves.toEqual({ width: 100, height: 200, cancelled: true });

    await flush();
    expect(calls).toEqual([1, 2]);
    second.resolve();
    await expect(run2).resolves.toEqual({ width: 100, height: 200, cancelled: false });
  });

  it('does not resize the canvas when the signal is already aborted', async () => {
    const render = vi.fn();
    const canvas = fakeCanvas(7, 9);
    const controller = new AbortController();
    controller.abort();

    const result = await renderPageToCanvas(fakeDocument(render), 1, canvas, 1, {
      signal: controller.signal,
    });

    expect(result).toEqual({ width: 100, height: 200, cancelled: true });
    expect(canvas.width).toBe(7);
    expect(canvas.height).toBe(9);
    expect(render).not.toHaveBeenCalled();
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
