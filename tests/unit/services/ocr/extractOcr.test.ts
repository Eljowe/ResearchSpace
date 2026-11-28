/**
 * Page-level OCR extraction pipeline (M8-03).
 *
 * The canvas rasteriser and tesseract are replaced by an injected factory and a
 * fake engine, so these cases pin ordering, progress, cancellation and page
 * naming without a PDF or a canvas.
 */

import { describe, expect, it } from 'vitest';
import type { LayoutItem } from '../../../../src/lib/anchor/types';
import type { OcrBitmap, OcrPageResult } from '../../../../src/lib/ocr/types';
import type { PdfJsHandle } from '../../../../src/services/pdf/extract';
import { extractionResultSchema, type ExtractionResult } from '../../../../src/services/pdf/schema';
import type { OcrEngine } from '../../../../src/services/ocr/engine';
import {
  extractWithOcr,
  pickThinPages,
  recognisePages,
} from '../../../../src/services/ocr/extractOcr';
import type { RasteriserFactory } from '../../../../src/services/ocr/raster';

/** A handle that must never be used: the injected factory opens no document. */
const UNUSED_PDFJS: PdfJsHandle = {
  getDocument() {
    throw new Error('the injected rasteriser must not open pdf.js');
  },
};

function lineItems(page: number, text: string): LayoutItem[] {
  const items: LayoutItem[] = [];
  let cursor = 0;
  let lineIndex = 0;
  for (const line of text.split('\n')) {
    if (line.length > 0) {
      items.push({
        page,
        x: 72,
        y: 72 + lineIndex * 20,
        w: 300,
        h: 12,
        str: line,
        charStart: cursor,
        charEnd: cursor + line.length,
        fontSize: 12,
        bold: false,
      });
    }
    cursor += line.length + 1;
    lineIndex += 1;
  }
  return items;
}

function buildExtraction(pageTexts: readonly string[]): ExtractionResult {
  let docText = '';
  const pages: Array<{ page: number; charStart: number; charEnd: number }> = [];
  const layoutPages: Array<{ page: number; width: number; height: number }> = [];
  const items: LayoutItem[] = [];

  pageTexts.forEach((text, index) => {
    const page = index + 1;
    const pageStart = docText.length;
    docText += text;
    pages.push({ page, charStart: pageStart, charEnd: docText.length });
    layoutPages.push({ page, width: 612, height: 792 });
    items.push(
      ...lineItems(page, text).map((item) => ({
        ...item,
        charStart: item.charStart + pageStart,
        charEnd: item.charEnd + pageStart,
      })),
    );
    if (page < pageTexts.length) docText += '\n';
  });

  return extractionResultSchema.parse({
    extractorVersion: 'pdfjs-dist@6.v1',
    docText,
    pages,
    layout: { pageCount: pageTexts.length, pages: layoutPages, items },
    warnings: [],
  });
}

function bitmap(page: number): OcrBitmap {
  return { width: page, height: 1, rgba: new Uint8ClampedArray(4) };
}

/** A real-shaped result with one line, so assembly produces items. */
function recognisedResult(text: string): OcrPageResult {
  const words = text.split(' ').map((word, index) => ({
    text: word,
    confidence: 90,
    box: { x: 100 + index * 100, y: 100, w: 80, h: 60 },
  }));
  const line = {
    text,
    confidence: 90,
    box: { x: 100, y: 100, w: 500, h: 60 },
    words,
  };
  return {
    text,
    confidence: 90,
    width: 2550,
    height: 3300,
    langs: ['eng'],
    blocks: [{ text, confidence: 90, box: line.box, lines: [line] }],
    durationMs: 1,
  };
}

interface Harness {
  readonly factory: RasteriserFactory;
  readonly engine: OcrEngine;
  readonly events: string[];
}

function harness(onRecognize?: (bitmap: OcrBitmap) => void): Harness {
  const events: string[] = [];
  const factory: RasteriserFactory = async () => ({
    async render(page) {
      events.push(`render:${page}`);
      return bitmap(page);
    },
    async dispose() {
      events.push('dispose');
    },
  });
  const engine: OcrEngine = {
    async recognizePage(ocrBitmap) {
      events.push(`recognize:${ocrBitmap.width}`);
      onRecognize?.(ocrBitmap);
      return recognisedResult(`recognised page ${ocrBitmap.width}`);
    },
    dispose() {
      // nothing to release in the fake
    },
  };
  return { factory, engine, events };
}

describe('pickThinPages', () => {
  it('uses strict < at the 100-character boundary', () => {
    const extraction = buildExtraction(['a'.repeat(99), 'b'.repeat(100), 'c'.repeat(101)]);
    expect(pickThinPages(extraction, 100)).toEqual([1]);
  });

  it('returns every page when the threshold is above all page lengths', () => {
    const extraction = buildExtraction(['one', 'two']);
    expect(pickThinPages(extraction, 100)).toEqual([1, 2]);
  });

  it('rejects a negative threshold', () => {
    const extraction = buildExtraction(['one']);
    expect(() => pickThinPages(extraction, -1)).toThrow(RangeError);
  });
});

describe('recognisePages', () => {
  it('renders and recognises one page at a time and disposes the rasteriser', async () => {
    const fake = harness();
    const results = await recognisePages({
      bytes: new Uint8Array([1]),
      pdfjs: UNUSED_PDFJS,
      engine: fake.engine,
      pages: [1, 2],
      createRasteriser: fake.factory,
    });

    expect([...results.keys()]).toEqual([1, 2]);
    expect(results.get(1)?.text).toBe('recognised page 1');
    expect(results.get(2)?.text).toBe('recognised page 2');
    expect(fake.events).toEqual(['render:1', 'recognize:1', 'render:2', 'recognize:2', 'dispose']);
  });

  it('reports render/recognize progress with page, index and total', async () => {
    const fake = harness();
    const progress: string[] = [];
    await recognisePages({
      bytes: new Uint8Array([1]),
      pdfjs: UNUSED_PDFJS,
      engine: fake.engine,
      pages: [3, 7],
      createRasteriser: fake.factory,
      onProgress: (event) => {
        progress.push(`${event.phase}:${event.page}@${event.index}/${event.total}`);
      },
    });

    expect(progress).toEqual([
      'render:3@1/2',
      'recognize:3@1/2',
      'render:7@2/2',
      'recognize:7@2/2',
    ]);
  });

  it('returns an empty map for no pages without opening a rasteriser', async () => {
    const fake = harness();
    const results = await recognisePages({
      bytes: new Uint8Array([1]),
      pdfjs: UNUSED_PDFJS,
      engine: fake.engine,
      pages: [],
      createRasteriser: async () => {
        throw new Error('must not create a rasteriser');
      },
    });
    expect(results.size).toBe(0);
  });

  it('rejects before any work when the signal is already aborted', async () => {
    const fake = harness();
    const controller = new AbortController();
    controller.abort();
    await expect(
      recognisePages({
        bytes: new Uint8Array([1]),
        pdfjs: UNUSED_PDFJS,
        engine: fake.engine,
        pages: [1],
        signal: controller.signal,
        createRasteriser: fake.factory,
      }),
    ).rejects.toMatchObject({ code: 'E_OCR_ABORTED' });
    expect(fake.events).toEqual([]);
  });

  it('names the page when the engine fails', async () => {
    const fake = harness((ocrBitmap) => {
      if (ocrBitmap.width === 2) throw new Error('boom');
    });
    await expect(
      recognisePages({
        bytes: new Uint8Array([1]),
        pdfjs: UNUSED_PDFJS,
        engine: fake.engine,
        pages: [1, 2],
        createRasteriser: fake.factory,
      }),
    ).rejects.toMatchObject({
      code: 'E_OCR_RECOGNIZE',
      message: expect.stringContaining('page 2'),
    });
  });
});

describe('extractWithOcr', () => {
  it('recognises only thin pages and merges them into the extraction', async () => {
    const base = buildExtraction(['a'.repeat(120), 'tiny']);
    const fake = harness();

    const merged = await extractWithOcr({
      sourceId: 'source-1',
      bytes: new Uint8Array([1]),
      pdfjs: UNUSED_PDFJS,
      engine: fake.engine,
      base,
      threshold: 100,
      createRasteriser: fake.factory,
    });

    expect(() => extractionResultSchema.parse(merged)).not.toThrow();
    expect(merged.extractorVersion).toBe('pdfjs-dist@6.v1+ocr:tesseract/v1');
    expect(merged.pages.map((range) => range.origin)).toEqual(['text', 'ocr']);
    expect(merged.docText).toContain('recognised page 2');
    expect(merged.warnings).toEqual(['ocr: 1 page recognised']);

    const first = merged.pages[0];
    expect(first).toBeDefined();
    if (first === undefined) return;
    // The digital page is byte-identical.
    expect(merged.docText.slice(first.charStart, first.charEnd)).toBe('a'.repeat(120));
  });

  it('returns the base unchanged when no page is thin', async () => {
    const base = buildExtraction(['a'.repeat(120), 'b'.repeat(120)]);
    const merged = await extractWithOcr({
      sourceId: 'source-1',
      bytes: new Uint8Array([1]),
      pdfjs: UNUSED_PDFJS,
      engine: harness().engine,
      base,
      threshold: 100,
      createRasteriser: async () => {
        throw new Error('must not create a rasteriser');
      },
    });
    expect(merged).toBe(base);
  });

  it('applies nothing when cancelled before the second page', async () => {
    const base = buildExtraction(['a'.repeat(120), 'tiny1', 'tiny2']);
    const before = JSON.stringify(base);
    const controller = new AbortController();
    // Abort right after the first page's recognition; the second page never renders.
    const fake = harness(() => controller.abort());

    await expect(
      extractWithOcr({
        sourceId: 'source-1',
        bytes: new Uint8Array([1]),
        pdfjs: UNUSED_PDFJS,
        engine: fake.engine,
        base,
        threshold: 100,
        signal: controller.signal,
        createRasteriser: fake.factory,
      }),
    ).rejects.toMatchObject({ code: 'E_OCR_ABORTED' });

    expect(JSON.stringify(base)).toBe(before);
    expect(fake.events).toEqual(['render:2', 'recognize:2', 'dispose']);
  });
});
