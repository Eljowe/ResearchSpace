/**
 * Page assembly (M8-03): word/line joining, page-local offsets and geometry.
 */

import { describe, expect, it } from 'vitest';
import { assembleOcrPage } from '../../../../src/lib/ocr/assemble';
import type { OcrBlock, OcrLine, OcrPageResult } from '../../../../src/lib/ocr/types';

const PAGE = { page: 2, pageSize: { width: 612, height: 792 }, pixelsPerPoint: 300 / 72 };

function line(
  text: string,
  box: { x: number; y: number; w: number; h: number },
  words: Array<{ text: string; box: { x: number; y: number; w: number; h: number } }>,
): OcrLine {
  return {
    text,
    confidence: 90,
    box,
    words: words.map((word) => ({ ...word, confidence: 90 })),
  };
}

function page(lines: OcrLine[]): OcrPageResult {
  const block: OcrBlock = {
    text: lines.map((entry) => entry.text).join('\n'),
    confidence: 90,
    box: { x: 100, y: 100, w: 300, h: 160 },
    lines,
  };
  return {
    text: block.text,
    confidence: 90,
    width: 2550,
    height: 3300,
    langs: ['eng'],
    blocks: [block],
    durationMs: 10,
  };
}

const simpleLines = (): OcrLine[] => [
  line('Hello world', { x: 100, y: 100, w: 300, h: 60 }, [
    { text: 'Hello', box: { x: 100, y: 100, w: 50, h: 60 } },
    { text: 'world', box: { x: 160, y: 100, w: 60, h: 60 } },
  ]),
  line('second line', { x: 100, y: 200, w: 300, h: 60 }, [
    { text: 'second', box: { x: 100, y: 200, w: 40, h: 60 } },
    { text: 'line', box: { x: 150, y: 200, w: 30, h: 60 } },
  ]),
];

describe('assembleOcrPage', () => {
  it('joins words by one space and lines by a newline, with no trailing newline', () => {
    const assembled = assembleOcrPage({ ...PAGE, result: page(simpleLines()) });
    expect(assembled.text).toBe('Hello world\nsecond line');
    expect(assembled.text.endsWith('\n')).toBe(false);
  });

  it('creates one item per line with page-local, end-exclusive offsets', () => {
    const assembled = assembleOcrPage({ ...PAGE, result: page(simpleLines()) });
    expect(assembled.items).toHaveLength(2);

    const [first, second] = assembled.items;
    expect(first).toBeDefined();
    expect(second).toBeDefined();
    if (first === undefined || second === undefined) return;

    expect(first.str).toBe('Hello world');
    expect(first.charStart).toBe(0);
    expect(first.charEnd).toBe(11);
    expect(second.str).toBe('second line');
    expect(second.charStart).toBe(12);
    expect(second.charEnd).toBe(assembled.text.length);

    for (const item of assembled.items) {
      expect(assembled.text.slice(item.charStart, item.charEnd)).toBe(item.str);
      expect(item.page).toBe(2);
      expect(item.bold).toBe(false);
    }
  });

  it('converts line geometry to PDF points and estimates a positive font size', () => {
    const assembled = assembleOcrPage({ ...PAGE, result: page(simpleLines()) });
    const first = assembled.items[0];
    expect(first).toBeDefined();
    if (first === undefined) return;

    expect(first.x).toBeCloseTo(100 / (300 / 72), 10);
    expect(first.y).toBeCloseTo(100 / (300 / 72), 10);
    expect(first.w).toBeCloseTo(300 / (300 / 72), 10);
    expect(first.h).toBeCloseTo(60 / (300 / 72), 10);
    expect(first.fontSize).toBeCloseTo((60 / (300 / 72)) * 0.75, 10);
  });

  it('returns word boxes outside LayoutItem, with offsets into the page text', () => {
    const assembled = assembleOcrPage({ ...PAGE, result: page(simpleLines()) });
    expect(assembled.words).toHaveLength(4);
    expect(assembled.words.map((word) => word.str)).toEqual(['Hello', 'world', 'second', 'line']);
    expect(assembled.words.map((word) => [word.charStart, word.charEnd])).toEqual([
      [0, 5],
      [6, 11],
      [12, 18],
      [19, 23],
    ]);

    const hello = assembled.words[0];
    expect(hello).toBeDefined();
    if (hello === undefined) return;
    expect(hello.page).toBe(2);
    expect(hello.x).toBeCloseTo(100 / (300 / 72), 10);
    expect(hello.w).toBeCloseTo(50 / (300 / 72), 10);

    const item = assembled.items[0];
    expect(item === undefined ? {} : 'words' in item ? 'has words' : 'no words').toBe('no words');
  });

  it('skips empty word runs instead of emitting double spaces', () => {
    const result = page([
      line('one two', { x: 100, y: 100, w: 200, h: 60 }, [
        { text: 'one', box: { x: 100, y: 100, w: 40, h: 60 } },
        { text: '   ', box: { x: 140, y: 100, w: 10, h: 60 } },
        { text: 'two', box: { x: 160, y: 100, w: 40, h: 60 } },
      ]),
    ]);
    const assembled = assembleOcrPage({ ...PAGE, result });
    expect(assembled.text).toBe('one two');
    expect(assembled.words.map((word) => word.str)).toEqual(['one', 'two']);
  });

  it("keeps a line that only has tesseract's text, collapsed", () => {
    const result = page([line('  fallback   text ', { x: 100, y: 100, w: 200, h: 60 }, [])]);
    const assembled = assembleOcrPage({ ...PAGE, result });
    expect(assembled.text).toBe('fallback text');
    expect(assembled.items).toHaveLength(1);
    expect(assembled.words).toEqual([]);
  });

  it('returns empty text, items and words for a blank page', () => {
    const assembled = assembleOcrPage({
      ...PAGE,
      result: {
        text: '',
        confidence: 0,
        width: 2550,
        height: 3300,
        langs: ['eng'],
        blocks: [],
        durationMs: 1,
      },
    });
    expect(assembled).toEqual({ text: '', items: [], words: [] });
  });
});
