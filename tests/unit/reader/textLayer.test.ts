/**
 * Selectable text for OCR pages (M8-04).
 *
 * The fixtures are parsed through `extractionResultSchema`, so the stored item
 * offsets are the document-global ones `mergeOcrPages` writes. The live items
 * mirror `PageCanvas.buildTextLayerItems`: page-local offsets and geometry in
 * PDF points.
 */

import { describe, expect, it } from 'vitest';
import type { LayoutItem } from '../../../src/lib/anchor/types';
import { pageLocalItems, selectTextLayerItems } from '../../../src/features/reader/textLayer';
import { extractionResultSchema, type ExtractionResult } from '../../../src/services/pdf/schema';

interface LocalItem {
  charStart: number;
  charEnd: number;
  str: string;
  x?: number;
  y?: number;
  w?: number;
  h?: number;
  fontSize?: number;
  bold?: boolean;
}

interface PageSpec {
  text: string;
  origin: 'text' | 'ocr';
  items?: readonly LocalItem[];
}

/** Build an extraction whose page offsets are document-global, like the cache. */
function buildExtraction(specs: readonly PageSpec[]): ExtractionResult {
  let docText = '';
  const pages: Array<{
    page: number;
    charStart: number;
    charEnd: number;
    origin: 'text' | 'ocr';
  }> = [];
  const layoutPages: Array<{ page: number; width: number; height: number }> = [];
  const items: LayoutItem[] = [];

  specs.forEach((spec, index) => {
    const page = index + 1;
    const pageStart = docText.length;
    docText += spec.text;
    pages.push({ page, charStart: pageStart, charEnd: docText.length, origin: spec.origin });
    layoutPages.push({ page, width: 612, height: 792 });

    for (const local of spec.items ?? []) {
      items.push({
        page,
        x: local.x ?? 72,
        y: local.y ?? 100,
        w: local.w ?? 200,
        h: local.h ?? 12,
        str: local.str,
        charStart: local.charStart + pageStart,
        charEnd: local.charEnd + pageStart,
        fontSize: local.fontSize ?? 12,
        bold: local.bold ?? false,
      });
    }

    if (page < specs.length) docText += '\n';
  });

  return extractionResultSchema.parse({
    extractorVersion: 'pdfjs-dist@5.v1+ocr:tesseract/v1',
    docText,
    pages,
    layout: { pageCount: specs.length, pages: layoutPages, items },
    warnings: [],
  });
}

function liveItem(overrides: Partial<LayoutItem> = {}): LayoutItem {
  return {
    page: 2,
    x: 10,
    y: 20,
    w: 30,
    h: 11,
    str: 'live',
    charStart: 0,
    charEnd: 4,
    fontSize: 11,
    bold: false,
    ...overrides,
  };
}

const DIGITAL = { text: 'digital page', origin: 'text' } as const;
const OCR = {
  text: 'recognised page',
  origin: 'ocr',
  items: [
    { charStart: 0, charEnd: 10, str: 'recognised', x: 72, y: 90, w: 180, h: 12 },
    { charStart: 11, charEnd: 15, str: 'page', x: 72, y: 110, w: 40, h: 12, fontSize: 12 },
  ],
} as const;

function pageStartOf(extraction: ExtractionResult, page: number): number {
  return extraction.pages[page - 1]?.charStart ?? -1;
}

describe('pageLocalItems', () => {
  it('converts document-global offsets against a page that does not start at 0', () => {
    const extraction = buildExtraction([DIGITAL, OCR]);
    const pageStart = pageStartOf(extraction, 2);
    expect(pageStart).toBeGreaterThan(0);

    const local = pageLocalItems(extraction, 2);

    expect(local).toEqual([
      {
        page: 2,
        x: 72,
        y: 90,
        w: 180,
        h: 12,
        str: 'recognised',
        charStart: 0,
        charEnd: 10,
        fontSize: 12,
        bold: false,
      },
      {
        page: 2,
        x: 72,
        y: 110,
        w: 40,
        h: 12,
        str: 'page',
        charStart: 11,
        charEnd: 15,
        fontSize: 12,
        bold: false,
      },
    ]);
    // The stored copy stays global; geometry is untouched by the conversion.
    const stored = extraction.layout.items.find((item) => item.page === 2);
    expect(stored?.charStart).toBe(pageStart);
    expect(local[1]?.y).toBe(110);
  });

  it('returns nothing for a page outside the document', () => {
    const extraction = buildExtraction([DIGITAL, OCR]);
    for (const page of [0, -1, 3, 2.5, Number.NaN]) {
      expect(pageLocalItems(extraction, page)).toEqual([]);
    }
  });

  it('returns nothing for a page with no extraction items', () => {
    const extraction = buildExtraction([DIGITAL, { ...OCR, items: [] }]);
    expect(pageLocalItems(extraction, 2)).toEqual([]);
  });

  it('drops an item whose range leaves its page', () => {
    const extraction = buildExtraction([
      DIGITAL,
      {
        text: 'short page',
        origin: 'ocr',
        items: [
          { charStart: 0, charEnd: 5, str: 'short' },
          { charStart: 6, charEnd: 500, str: 'runaway' },
        ],
      },
    ]);
    expect(pageLocalItems(extraction, 2).map((item) => item.str)).toEqual(['short']);
  });
});

describe('selectTextLayerItems', () => {
  it('keeps the live items for a digital page, even when the extraction has some', () => {
    const extraction = buildExtraction([
      {
        text: 'digital page',
        origin: 'text',
        items: [{ charStart: 0, charEnd: 7, str: 'cached' }],
      },
    ]);
    const live = [liveItem({ page: 1, str: 'digital', charStart: 0, charEnd: 7 })];

    const decision = selectTextLayerItems({ page: 1, live, extraction });

    expect(decision.source).toBe('live');
    expect(decision.items).toBe(live);
    expect(decision.items).toEqual(live);
  });

  it('switches an OCR page to page-local extraction items', () => {
    const extraction = buildExtraction([DIGITAL, OCR]);
    const live = [liveItem({ page: 2 })];

    const decision = selectTextLayerItems({ page: 2, live, extraction });

    expect(decision.source).toBe('extraction');
    expect(decision.items).not.toBe(live);
    expect(decision.items.map((item) => [item.str, item.charStart, item.charEnd])).toEqual([
      ['recognised', 0, 10],
      ['page', 11, 15],
    ]);
    expect(decision.items.every((item) => item.page === 2)).toBe(true);
    // PDF points pass straight through: the canvas applies the zoom scale.
    expect(decision.items[0]).toMatchObject({ x: 72, y: 90, w: 180, h: 12, fontSize: 12 });
  });

  it('falls back to the live layer when an OCR page has no items', () => {
    const extraction = buildExtraction([DIGITAL, { ...OCR, items: [] }]);
    const live = [liveItem({ page: 2 })];

    const decision = selectTextLayerItems({ page: 2, live, extraction });

    expect(decision.source).toBe('live');
    expect(decision.items).toBe(live);
  });

  it('falls back to the live layer when every OCR item was dropped', () => {
    const extraction = buildExtraction([
      DIGITAL,
      {
        text: 'short page',
        origin: 'ocr',
        items: [{ charStart: 0, charEnd: 500, str: 'runaway' }],
      },
    ]);
    const live = [liveItem({ page: 2 })];

    const decision = selectTextLayerItems({ page: 2, live, extraction });

    expect(decision.source).toBe('live');
    expect(decision.items).toBe(live);
  });

  it('has nothing to render when neither layer carries items', () => {
    const extraction = buildExtraction([DIGITAL]);
    const live: LayoutItem[] = [];

    const decision = selectTextLayerItems({ page: 1, live, extraction });

    expect(decision.source).toBe('none');
    expect(decision.items).toBe(live);
  });

  it('keeps the live layer without an extraction', () => {
    const live = [liveItem()];
    const decision = selectTextLayerItems({ page: 2, live, extraction: null });
    expect(decision.source).toBe('live');
    expect(decision.items).toBe(live);
  });

  const pageCases: Array<{ label: string; page: number }> = [
    { label: 'page zero', page: 0 },
    { label: 'a page past the end', page: 3 },
    { label: 'a fractional page', page: 1.5 },
    { label: 'a NaN page', page: Number.NaN },
  ];

  it.each(pageCases)('keeps the live layer for $label', ({ page }) => {
    const extraction = buildExtraction([DIGITAL, OCR]);
    const live = [liveItem({ page: 2 })];
    const decision = selectTextLayerItems({ page, live, extraction });
    expect(decision.source).toBe('live');
    expect(decision.items).toBe(live);
  });
});
