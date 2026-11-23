/**
 * One recognised page -> page-local text, `LayoutItem`s and word boxes (M8-03).
 *
 * Text assembly mirrors `src/services/pdf/extract.ts`:
 *  - a newline separates items of one page (lines 289-291: `if (docText.length >
 *    pageStart) docText += '\n'` before appending an item), and
 *  - assembly stops there: the page separator between pages (extract.ts line
 *    313) is `merge.ts`'s job, not this module's.
 *
 * The result is therefore one page-local string with no trailing newline. Every
 * `charStart`/`charEnd` is a UTF-16 code-unit offset into that string,
 * end-exclusive, exactly like the extractor's items; the extraction schema's
 * `superRefine` depends on that.
 *
 * Geometry is converted through `coords.ts`: PDF points, top-left origin. Word
 * boxes are returned separately because the reader's selectable text layer will
 * need them per word; they are deliberately not `LayoutItem`s, whose contract is
 * one entry per line.
 *
 * Pure and synchronous.
 */

import type { LayoutItem } from '../anchor/types';
import { bitmapBoxToPdf, estimateFontSize, type PageSizePt } from './coords';
import { orderBlocks } from './order';
import type { OcrBox, OcrPageResult } from './types';

/** A recognised word in PDF points, page-local character offsets. */
export interface OcrPageWord {
  readonly page: number;
  readonly str: string;
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  /** UTF-16 code-unit offset into the page text, end-exclusive. */
  readonly charStart: number;
  readonly charEnd: number;
  readonly confidence: number;
}

export interface AssemblePageInput {
  /** 1-based PDF page number. */
  readonly page: number;
  /** The page box in PDF points; bitmap boxes are clamped to it. */
  readonly pageSize: PageSizePt;
  readonly result: OcrPageResult;
  /** Bitmap pixels per PDF point, e.g. 300/72. */
  readonly pixelsPerPoint: number;
}

export interface AssembledPage {
  /** Page-local text: lines joined by '\n', no trailing newline. */
  readonly text: string;
  /** One item per non-empty line, ordered by `charStart`. */
  readonly items: LayoutItem[];
  /** Word boxes for a selectable text layer; not part of `LayoutItem`. */
  readonly words: OcrPageWord[];
}

const WHITESPACE_RUN = /\s+/g;

function collapseWhitespace(value: string): string {
  return value.replace(WHITESPACE_RUN, ' ').trim();
}

interface LineWord {
  readonly str: string;
  readonly box: OcrBox;
  readonly confidence: number;
  /** Offset relative to the line start. */
  readonly charStart: number;
  readonly charEnd: number;
}

/** A line's text and its word runs, built from words and joined by one space. */
function buildLine(line: {
  readonly text: string;
  readonly words: readonly {
    readonly text: string;
    readonly box: OcrBox;
    readonly confidence: number;
  }[];
}): { text: string; words: LineWord[] } {
  let text = '';
  const words: LineWord[] = [];

  for (const word of line.words) {
    const str = collapseWhitespace(word.text);
    if (str.length === 0) continue;
    if (text.length > 0) text += ' ';
    const charStart = text.length;
    text += str;
    words.push({
      str,
      box: word.box,
      confidence: word.confidence,
      charStart,
      charEnd: text.length,
    });
  }

  // A line with no usable word boxes still has tesseract's text; keep it rather
  // than dropping a line of the page.
  if (text.length === 0) return { text: collapseWhitespace(line.text), words: [] };
  return { text, words };
}

/**
 * Assemble one page. The page number is trusted to be valid; the caller got it
 * from the extracted document's own page list.
 */
export function assembleOcrPage(input: AssemblePageInput): AssembledPage {
  if (!Number.isInteger(input.page) || input.page < 1) {
    throw new RangeError(`page must be a positive integer, got ${input.page}`);
  }

  const { page, pageSize, result, pixelsPerPoint } = input;
  let text = '';
  const items: LayoutItem[] = [];
  const words: OcrPageWord[] = [];

  for (const block of orderBlocks(result.blocks)) {
    for (const line of block.lines) {
      const built = buildLine(line);
      if (built.text.length === 0) continue;

      if (text.length > 0) text += '\n';
      const lineStart = text.length;
      text += built.text;

      const box = bitmapBoxToPdf(line.box, pageSize, pixelsPerPoint);
      items.push({
        page,
        x: box.x,
        y: box.y,
        w: box.w,
        h: box.h,
        str: built.text,
        charStart: lineStart,
        charEnd: text.length,
        fontSize: estimateFontSize(line.box, pixelsPerPoint),
        bold: false,
      });

      for (const word of built.words) {
        const wordBox = bitmapBoxToPdf(word.box, pageSize, pixelsPerPoint);
        words.push({
          page,
          str: word.str,
          x: wordBox.x,
          y: wordBox.y,
          w: wordBox.w,
          h: wordBox.h,
          charStart: lineStart + word.charStart,
          charEnd: lineStart + word.charEnd,
          confidence: word.confidence,
        });
      }
    }
  }

  return { text, items, words };
}
