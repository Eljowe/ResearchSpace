/**
 * Regression: GHSA-hq66-cqwq-w95j (CVE-2026-16633) in pdfjs-dist < 6.2.108.
 *
 * pdf.js defaults `enableScripting` to true, so opening a malicious PDF ran its
 * embedded JavaScript in the renderer — where `llm_key_get` returns raw API
 * keys. The reader path (`render.ts`) was the hole: it spelled its own options
 * and only passed `wasmUrl`. These cases pin the shared helper and every
 * `getDocument` call site, so a new call cannot forget the switches again.
 */

import { describe, expect, it } from 'vitest';
import { createPdfRasteriser } from '../../../../src/services/ocr/raster';
import { pdfDocumentOptions } from '../../../../src/services/pdf/documentOptions';
import {
  countPdfPages,
  extractPaper,
  type PdfDocumentParams,
  type PdfJsHandle,
} from '../../../../src/services/pdf/extract';

interface RecordingHandle {
  readonly handle: PdfJsHandle;
  readonly calls: PdfDocumentParams[];
}

/**
 * A pdf.js handle that records the parameters and answers one empty page.
 * `numPages: 1` plus a zero-size viewport keeps extraction on its empty-page
 * branch, so the document opens without reading any text.
 */
function recordingHandle(): RecordingHandle {
  const calls: PdfDocumentParams[] = [];
  return {
    calls,
    handle: {
      getDocument(params) {
        calls.push(params);
        return {
          promise: Promise.resolve({
            numPages: 1,
            getPage: async () => ({
              getViewport: () => ({ width: 0, height: 0 }),
              getTextContent: async () => ({ items: [] }),
            }),
            destroy: async () => {},
          }),
        };
      },
    },
  };
}

function onlyCall(calls: readonly PdfDocumentParams[]): PdfDocumentParams {
  const params = calls[0];
  if (params === undefined || calls.length !== 1) {
    throw new Error(`expected exactly one getDocument call, got ${calls.length}`);
  }
  return params;
}

describe('GHSA-hq66-cqwq-w95j: a PDF cannot run JavaScript in the renderer', () => {
  it('pdfDocumentOptions turns scripting and eval off, and keeps the caller bytes', () => {
    const bytes = new Uint8Array([0x25, 0x50, 0x44, 0x46]);

    const options = pdfDocumentOptions(bytes);

    expect(options.data).toBe(bytes);
    expect(options.verbosity).toBe(0);
    expect(options.enableScripting).toBe(false);
    expect(options.isEvalSupported).toBe(false);
    expect(options.wasmUrl).toBeUndefined();
  });

  it('the only override is the decoder directory; neither switch can be re-enabled', () => {
    const options = pdfDocumentOptions(new Uint8Array([1]), { wasmUrl: '/pdfjs/wasm/' });

    expect(options.wasmUrl).toBe('/pdfjs/wasm/');
    expect(options.enableScripting).toBe(false);
    expect(options.isEvalSupported).toBe(false);
  });

  it('countPdfPages opens with both switches off', async () => {
    const { handle, calls } = recordingHandle();

    await countPdfPages(new Uint8Array([0x25, 0x50, 0x44, 0x46]), { pdfjs: handle });

    const params = onlyCall(calls);
    expect(params.enableScripting).toBe(false);
    expect(params.isEvalSupported).toBe(false);
  });

  it('extractPaper opens with both switches off', async () => {
    const { handle, calls } = recordingHandle();

    await extractPaper(new Uint8Array([0x25, 0x50, 0x44, 0x46]), { pdfjs: handle });

    const params = onlyCall(calls);
    expect(params.enableScripting).toBe(false);
    expect(params.isEvalSupported).toBe(false);
  });

  it('the OCR rasteriser opens with both switches off', async () => {
    const { handle, calls } = recordingHandle();

    const rasteriser = await createPdfRasteriser({
      bytes: new Uint8Array([0x25, 0x50, 0x44, 0x46]),
      pdfjs: handle,
    });
    await rasteriser.dispose();

    const params = onlyCall(calls);
    expect(params.enableScripting).toBe(false);
    expect(params.isEvalSupported).toBe(false);
  });
});
