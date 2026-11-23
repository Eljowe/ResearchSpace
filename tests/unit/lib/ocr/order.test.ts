/**
 * Reading order heuristics (M8-03).
 *
 * Every case is a hand-built page of blocks: bitmap-pixel boxes, one line each,
 * so the tests pin the ordering rule and not tesseract.
 */

import { describe, expect, it } from 'vitest';
import { orderBlocks } from '../../../../src/lib/ocr/order';
import type { OcrBlock } from '../../../../src/lib/ocr/types';

function block(text: string, x: number, y: number, w: number, h: number): OcrBlock {
  const box = { x, y, w, h };
  return {
    text,
    confidence: 90,
    box,
    lines: [{ text, confidence: 90, box, words: [] }],
  };
}

function texts(blocks: readonly OcrBlock[]): string[] {
  return blocks.map((entry) => entry.text);
}

/** Two columns, three blocks each, deliberately not in reading order. */
function twoColumns(): OcrBlock[] {
  return [
    block('right 3', 320, 690, 240, 200),
    block('left 2', 40, 400, 240, 200),
    block('right 1', 320, 130, 240, 200),
    block('left 3', 40, 680, 240, 200),
    block('right 2', 320, 410, 240, 200),
    block('left 1', 40, 120, 240, 200),
  ];
}

describe('orderBlocks', () => {
  it('returns an empty list for an empty page', () => {
    expect(orderBlocks([])).toEqual([]);
  });

  it('orders a single column top-to-bottom and left-to-right', () => {
    const blocks = [
      block('third', 40, 400, 400, 80),
      block('second', 120, 200, 400, 80),
      block('first', 40, 100, 400, 80),
    ];
    expect(texts(orderBlocks(blocks))).toEqual(['first', 'second', 'third']);
  });

  it('orders two columns left first, each top-to-bottom, from shuffled input', () => {
    expect(texts(orderBlocks(twoColumns()))).toEqual([
      'left 1',
      'left 2',
      'left 3',
      'right 1',
      'right 2',
      'right 3',
    ]);
  });

  it('falls back to top-to-bottom when a full-width title spans the gutter', () => {
    const blocks = [block('Title', 40, 40, 520, 60), ...twoColumns()];
    expect(texts(orderBlocks(blocks))).toEqual([
      'Title',
      'left 1',
      'right 1',
      'left 2',
      'right 2',
      'left 3',
      'right 3',
    ]);
  });

  it('falls back to top-to-bottom when a full-width footnote spans the gutter', () => {
    const blocks = [...twoColumns(), block('footnote', 40, 900, 520, 40)];
    expect(texts(orderBlocks(blocks))).toEqual([
      'left 1',
      'right 1',
      'left 2',
      'right 2',
      'left 3',
      'right 3',
      'footnote',
    ]);
  });

  it('falls back when one side has fewer than two blocks', () => {
    const blocks = [
      block('left top', 40, 100, 240, 300),
      block('right only', 320, 100, 240, 300),
      block('left bottom', 40, 600, 240, 300),
    ];
    // Column order would put both left blocks first; plain top-to-bottom
    // interleaves the right block between them.
    expect(texts(orderBlocks(blocks))).toEqual(['left top', 'right only', 'left bottom']);
  });

  it('falls back when the gap is too narrow to be a gutter', () => {
    const blocks = [
      block('left 1', 40, 100, 240, 200),
      block('left 2', 40, 400, 240, 200),
      block('right 1', 282, 100, 240, 200),
      block('right 2', 282, 400, 240, 200),
    ];
    // The 2 px gap is below MIN_GUTTER_PX; y order interleaves the sides.
    expect(texts(orderBlocks(blocks))).toEqual(['left 1', 'right 1', 'left 2', 'right 2']);
  });

  it('falls back when each side is only a row of side-by-side blocks', () => {
    const blocks = [
      block('left', 40, 100, 240, 80),
      block('right 1', 320, 100, 240, 80),
      block('right 2', 320, 110, 240, 80),
    ];
    // Two right blocks but neither side is taller than a row: not a column.
    expect(texts(orderBlocks(blocks))).toEqual(['left', 'right 1', 'right 2']);
  });

  it('appends empty blocks after the columns', () => {
    const empty: OcrBlock = {
      text: '',
      confidence: 0,
      box: { x: 0, y: 0, w: 0, h: 0 },
      lines: [],
    };
    const ordered = orderBlocks([...twoColumns(), empty]);
    expect(ordered[ordered.length - 1]).toBe(empty);
    expect(texts(ordered.slice(0, 6))).toEqual([
      'left 1',
      'left 2',
      'left 3',
      'right 1',
      'right 2',
      'right 3',
    ]);
  });
});
