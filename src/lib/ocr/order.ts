/**
 * Reading order for one page's OCR blocks.
 *
 * tesseract reports blocks with bitmap-pixel boxes (top-left origin), often in a
 * usable order, but a two-column journal page can interleave the columns. This
 * module imposes a deterministic order before assembly.
 *
 * Rule: when a page is confidently two-column, the left band is ordered
 * top-to-bottom and then the right band top-to-bottom. Otherwise blocks are
 * ordered top-to-bottom (y, then x), which is the only safe order for a
 * single-column page and for an ambiguous layout.
 *
 * Confidence requires all of:
 *  - one gutter with at least two blocks on each side;
 *  - a gutter at least `MIN_GUTTER_PX` and `MIN_GUTTER_RATIO` of the block span
 *    wide (a wide word gap must not read as a column gutter);
 *  - no block crossing the gutter (a full-width banner, title or footnote);
 *  - each side tall enough to be a column, not a row of side-by-side blocks.
 *
 * Limits: only one gutter is considered, so a three-column page, a narrow side
 * column or a sidebar falls back to top-to-bottom. A full-width title or
 * footnote makes the whole page fall back, including its otherwise clean
 * columns. Rotated and vertical text is not detected. Blocks with no lines are
 * ignored for detection and appended, still top-to-bottom, after the columns.
 *
 * Pure and synchronous: no imports outside `src/lib`.
 */

import type { OcrBlock } from './types';

/** A gutter narrower than this many bitmap pixels is not a column gutter. */
const MIN_GUTTER_PX = 6;
/** A gutter narrower than this fraction of the block span is not a gutter. */
const MIN_GUTTER_RATIO = 0.015;
/** At least this many blocks must sit on each side of the gutter. */
const MIN_BLOCKS_PER_COLUMN = 2;
/** Each side must span at least this many median block heights. */
const COLUMN_TALLNESS_RATIO = 1.5;

function compareText(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/** Top-to-bottom, then left-to-right: the single-column reading order. */
function compareTopDown(a: OcrBlock, b: OcrBlock): number {
  if (a.box.y !== b.box.y) return a.box.y - b.box.y;
  if (a.box.x !== b.box.x) return a.box.x - b.box.x;
  return compareText(a.text, b.text);
}

function topDown(blocks: readonly OcrBlock[]): OcrBlock[] {
  return [...blocks].sort(compareTopDown);
}

interface Interval {
  readonly block: OcrBlock;
  readonly left: number;
  readonly right: number;
  readonly top: number;
  readonly bottom: number;
}

function isMeasurable(block: OcrBlock): boolean {
  const { x, y, w, h } = block.box;
  return (
    Number.isFinite(x) &&
    Number.isFinite(y) &&
    Number.isFinite(w) &&
    Number.isFinite(h) &&
    w > 0 &&
    h > 0
  );
}

function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >>> 1;
  if (sorted.length % 2 === 1) return sorted[middle] ?? 0;
  const lower = sorted[middle - 1] ?? 0;
  const upper = sorted[middle] ?? 0;
  return (lower + upper) / 2;
}

function verticalSpan(blocks: readonly OcrBlock[]): number {
  if (blocks.length === 0) return 0;
  let top = Number.POSITIVE_INFINITY;
  let bottom = Number.NEGATIVE_INFINITY;
  for (const block of blocks) {
    if (block.box.y < top) top = block.box.y;
    if (block.box.y + block.box.h > bottom) bottom = block.box.y + block.box.h;
  }
  return bottom - top;
}

/**
 * The confident two-column order, or `null` when the layout is ambiguous.
 * `blocks` are all measurable and carry at least one line.
 */
function columnOrder(blocks: readonly OcrBlock[]): OcrBlock[] | null {
  if (blocks.length < MIN_BLOCKS_PER_COLUMN * 2) return null;

  const intervals: Interval[] = blocks.map((block) => ({
    block,
    left: block.box.x,
    right: block.box.x + block.box.w,
    top: block.box.y,
    bottom: block.box.y + block.box.h,
  }));

  let minLeft = Number.POSITIVE_INFINITY;
  let maxRight = Number.NEGATIVE_INFINITY;
  for (const interval of intervals) {
    if (interval.left < minLeft) minLeft = interval.left;
    if (interval.right > maxRight) maxRight = interval.right;
  }
  const span = maxRight - minLeft;
  if (!(span > 0)) return null;

  // Sweep by left edge, tracking the furthest right edge seen. The widest
  // uncovered gap is the only gutter candidate.
  const sorted = [...intervals].sort(
    (a, b) => a.left - b.left || b.right - a.right || compareText(a.block.text, b.block.text),
  );
  let reach = sorted[0]?.right ?? 0;
  let bestGap = 0;
  let bandLeft = 0;
  let bandRight = 0;
  for (let index = 1; index < sorted.length; index += 1) {
    const next = sorted[index];
    if (next === undefined) continue;
    const gap = next.left - reach;
    if (gap > bestGap) {
      bestGap = gap;
      bandLeft = reach;
      bandRight = next.left;
    }
    if (next.right > reach) reach = next.right;
  }

  if (bestGap < Math.max(MIN_GUTTER_PX, span * MIN_GUTTER_RATIO)) return null;

  // A block spanning the candidate gutter is a banner, title or footnote, not
  // a column; the page is ambiguous.
  for (const interval of intervals) {
    if (interval.left < bandRight && interval.right > bandLeft) return null;
  }

  const left: OcrBlock[] = [];
  const right: OcrBlock[] = [];
  for (const interval of intervals) {
    if (interval.right <= bandLeft) {
      left.push(interval.block);
    } else if (interval.left >= bandRight) {
      right.push(interval.block);
    } else {
      return null;
    }
  }

  if (left.length < MIN_BLOCKS_PER_COLUMN || right.length < MIN_BLOCKS_PER_COLUMN) {
    return null;
  }

  const medianHeight = median(intervals.map((interval) => interval.bottom - interval.top));
  if (!(medianHeight > 0)) return null;
  if (verticalSpan(left) < COLUMN_TALLNESS_RATIO * medianHeight) return null;
  if (verticalSpan(right) < COLUMN_TALLNESS_RATIO * medianHeight) return null;

  left.sort(compareTopDown);
  right.sort(compareTopDown);
  return [...left, ...right];
}

/**
 * Deterministic reading order for one page's blocks. Pure; the input array is
 * not modified.
 */
export function orderBlocks(blocks: readonly OcrBlock[]): OcrBlock[] {
  if (blocks.length === 0) return [];

  const textBlocks: OcrBlock[] = [];
  const emptyBlocks: OcrBlock[] = [];
  for (const block of blocks) {
    if (block.lines.length === 0) emptyBlocks.push(block);
    else textBlocks.push(block);
  }

  // Unmeasurable blocks cannot prove a column layout; leave them to the
  // fallback so they keep a defensible position.
  const measurable = textBlocks.filter(isMeasurable);
  const unmeasurable = textBlocks.filter((block) => !isMeasurable(block));
  if (unmeasurable.length > 0) return topDown(blocks);

  const columns = columnOrder(measurable);
  if (columns === null) return topDown(blocks);
  return [...columns, ...topDown(emptyBlocks)];
}
