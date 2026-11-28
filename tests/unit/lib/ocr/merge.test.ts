/**
 * Merging recognised pages into an extraction (M8-03).
 *
 * The fixtures are built through `extractionResultSchema`, so every base is a
 * result the rest of the app would accept; the merge output is parsed again to
 * prove it satisfies the same offset invariants.
 */

import { describe, expect, it } from 'vitest';
import { buildDocIndex } from '../../../../src/lib/anchor/docIndex';
import { resolveQuote } from '../../../../src/lib/anchor/resolve';
import type { LayoutItem } from '../../../../src/lib/anchor/types';
import {
  mergeOcrPages,
  ocrExtractorVersion,
  OCR_ENGINE_ID,
  OCR_PIPELINE_VERSION,
  type RecognisedPage,
} from '../../../../src/lib/ocr/merge';
import { extractionResultSchema, type ExtractionResult } from '../../../../src/services/pdf/schema';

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

function recognisedPage(page: number, text: string): RecognisedPage {
  return { page, text, items: lineItems(page, text) };
}

const BASE_TEXT = ['digital page one\nwith two lines', 'tiny', 'digital page three\nanother line'];
const PAGE_ONE = BASE_TEXT[0] ?? '';
const PAGE_TWO = BASE_TEXT[1] ?? '';
const PAGE_THREE = BASE_TEXT[2] ?? '';
const OCR_TEXT = 'recognised page two\nits second line';

function mergedFixture(): { base: ExtractionResult; merged: ReturnType<typeof mergeOcrPages> } {
  const base = buildExtraction(BASE_TEXT);
  const merged = mergeOcrPages(base, [recognisedPage(2, OCR_TEXT)], {
    extractorVersion: 'pdfjs-dist@6.v1+ocr:tesseract/v1',
  });
  return { base, merged };
}

describe('ocrExtractorVersion', () => {
  it('composes base, engine and pipeline version', () => {
    expect(ocrExtractorVersion('pdfjs-dist@6.v1')).toBe(
      `pdfjs-dist@6.v1+ocr:${OCR_ENGINE_ID}/${OCR_PIPELINE_VERSION}`,
    );
    expect(ocrExtractorVersion('pdfjs-dist@6.v1', 'tesseract')).toBe(
      'pdfjs-dist@6.v1+ocr:tesseract/v1',
    );
  });

  it('rejects an empty base or engine id', () => {
    expect(() => ocrExtractorVersion('')).toThrow(RangeError);
    expect(() => ocrExtractorVersion('pdfjs-dist@6.v1', '')).toThrow(RangeError);
  });
});

describe('mergeOcrPages', () => {
  it('returns the base unchanged for an empty recognised list', () => {
    const base = buildExtraction(BASE_TEXT);
    expect(mergeOcrPages(base, [], { extractorVersion: 'anything' })).toBe(base);
  });

  it('rebuilds docText page by page and keeps digital pages byte-identical', () => {
    const { base, merged } = mergedFixture();
    expect(merged.docText).toBe(`${PAGE_ONE}\n${OCR_TEXT}\n${PAGE_THREE}`);

    for (const pageNumber of [1, 3]) {
      const baseRange = base.pages[pageNumber - 1];
      const mergedRange = merged.pages[pageNumber - 1];
      expect(baseRange).toBeDefined();
      expect(mergedRange).toBeDefined();
      if (baseRange === undefined || mergedRange === undefined) return;
      expect(merged.docText.slice(mergedRange.charStart, mergedRange.charEnd)).toBe(
        base.docText.slice(baseRange.charStart, baseRange.charEnd),
      );
    }
  });

  it('sets origin text/ocr on each page range', () => {
    const { merged } = mergedFixture();
    expect(merged.pages.map((range) => range.origin)).toEqual(['text', 'ocr', 'text']);
    expect(merged.pages.map((range) => range.page)).toEqual([1, 2, 3]);
  });

  it('shifts a digital page after a recognised page by the page-length delta', () => {
    const { base, merged } = mergedFixture();
    const baseRange = base.pages[2];
    const mergedRange = merged.pages[2];
    expect(baseRange).toBeDefined();
    expect(mergedRange).toBeDefined();
    if (baseRange === undefined || mergedRange === undefined) return;

    const delta = OCR_TEXT.length - PAGE_TWO.length;
    expect(mergedRange.charStart).toBe(baseRange.charStart + delta);
    expect(mergedRange.charEnd).toBe(baseRange.charEnd + delta);

    const baseItem = base.layout.items.find((item) => item.page === 3);
    const mergedItem = merged.layout.items.find((item) => item.page === 3);
    expect(baseItem).toBeDefined();
    expect(mergedItem).toBeDefined();
    if (baseItem === undefined || mergedItem === undefined) return;
    expect(mergedItem.charStart).toBe(baseItem.charStart + delta);
    expect(mergedItem.charEnd).toBe(baseItem.charEnd + delta);
    expect(mergedItem.str).toBe(baseItem.str);
  });

  it('produces schema-valid offsets and items in charStart order', () => {
    const { merged } = mergedFixture();
    expect(() => extractionResultSchema.parse(merged)).not.toThrow();

    let previous = 0;
    for (const item of merged.layout.items) {
      expect(item.charStart).toBeGreaterThanOrEqual(previous);
      expect(item.charEnd).toBeLessThanOrEqual(merged.docText.length);
      expect(merged.docText.slice(item.charStart, item.charEnd)).toBe(item.str);
      previous = item.charStart;
    }
  });

  it('appends its warning without dropping existing ones', () => {
    const base = extractionResultSchema.parse({
      ...buildExtraction(BASE_TEXT),
      warnings: ['page 2: dropped 1 text item(s)'],
    });
    const merged = mergeOcrPages(base, [recognisedPage(2, OCR_TEXT)], {
      extractorVersion: 'pdfjs-dist@6.v1+ocr:tesseract/v1',
    });
    expect(merged.warnings).toEqual(['page 2: dropped 1 text item(s)', 'ocr: 1 page recognised']);
  });

  it('lets an OCR quote resolve through resolveQuote against the merged document', () => {
    const base = buildExtraction(['Introduction\nSome text.', 'x']);
    const quoteText = 'The quick brown fox jumps over the lazy dog.';
    const merged = mergeOcrPages(base, [recognisedPage(2, quoteText)], {
      extractorVersion: 'pdfjs-dist@6.v1+ocr:tesseract/v1',
    });
    const index = buildDocIndex({ docText: merged.docText, layout: merged.layout });

    const match = resolveQuote(index, 'quick brown fox');
    expect(match).not.toBeNull();
    if (match === null) return;
    expect(match.method).toBe('exact');
    expect(match.page).toBe(2);
    expect(match.quote).toBe('quick brown fox');
    expect(match.rects).toHaveLength(1);
    expect(match.rects[0]?.page).toBe(2);
  });

  it('still resolves a normalised quote from OCR text', () => {
    const base = buildExtraction(['Intro', 'x']);
    const merged = mergeOcrPages(base, [recognisedPage(2, 'It\u2019s a well\u2011known fact.')], {
      extractorVersion: 'pdfjs-dist@6.v1+ocr:tesseract/v1',
    });
    const index = buildDocIndex({ docText: merged.docText, layout: merged.layout });

    const match = resolveQuote(index, "It's a well-known fact");
    expect(match).not.toBeNull();
    if (match === null) return;
    expect(match.method).toBe('exact');
    expect(match.page).toBe(2);
  });

  it('rejects a page recognised twice', () => {
    const base = buildExtraction(BASE_TEXT);
    expect(() =>
      mergeOcrPages(base, [recognisedPage(2, 'a'), recognisedPage(2, 'b')], {
        extractorVersion: 'x',
      }),
    ).toThrow(RangeError);
  });

  it('rejects a page outside the document', () => {
    const base = buildExtraction(BASE_TEXT);
    expect(() => mergeOcrPages(base, [recognisedPage(99, 'a')], { extractorVersion: 'x' })).toThrow(
      RangeError,
    );
  });

  it('rejects items that fall outside the recognised page text', () => {
    const base = buildExtraction(BASE_TEXT);
    const page = recognisedPage(2, 'short');
    const broken: RecognisedPage = {
      page: 2,
      text: page.text,
      items: [
        {
          page: 2,
          x: 0,
          y: 0,
          w: 10,
          h: 10,
          str: 'way too long',
          charStart: 0,
          charEnd: 100,
          fontSize: 10,
          bold: false,
        },
      ],
    };
    expect(() => mergeOcrPages(base, [broken], { extractorVersion: 'x' })).toThrow(RangeError);
  });
});
