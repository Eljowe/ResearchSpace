/**
 * Maps a range in `docText` to the rectangles of the text layer items it
 * covers. Each item is clamped to the selected character sub-range so a
 * selection that starts or ends mid-item paints the glyph run, not the whole
 * authored line. Items on the same visual line are unioned; every line on
 * every page becomes one `AnchorRect`, padded by 1 pt so thin glyph boxes stay
 * visible.
 */

import type { AnchorRect, LayoutItem, PaperLayout } from './types';

const PADDING = 1;
/** A vertical jump larger than this fraction of the font size starts a line. */
const LINE_TOLERANCE = 0.5;
/**
 * A horizontal gap wider than this many font sizes is a column gutter rather
 * than a word space, so two columns sharing a visual line stay two rects.
 */
const COLUMN_GAP = 2;
const WHITESPACE = /^\s$/;

interface Box {
  page: number;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

function compareItems(a: LayoutItem, b: LayoutItem): number {
  if (a.page !== b.page) return a.page - b.page;
  if (a.y !== b.y) return a.y - b.y;
  return a.x - b.x;
}

function clamp01(value: number): number {
  if (value < 0) return 0;
  if (value > 1) return 1;
  return value;
}

function isWhitespace(char: string): boolean {
  return WHITESPACE.test(char);
}

interface ClampedBox {
  x1: number;
  x2: number;
}

/**
 * Clamps an item to `[start, end)` proportionally by character offset. The
 * first and last item of the selection additionally drop whitespace at the
 * selection edges, but only when `str` maps one character per offset; when
 * the lengths disagree the per-character guess is skipped.
 */
function clampedBox(
  item: LayoutItem,
  start: number,
  end: number,
  trimLeft: boolean,
  trimRight: boolean,
): ClampedBox {
  const span = item.charEnd - item.charStart;
  // A degenerate item cannot be split by offset; keep its whole box.
  if (span <= 0) return { x1: item.x, x2: item.x + item.w };

  let from = Math.round(clamp01((Math.max(start, item.charStart) - item.charStart) / span) * span);
  let to = Math.round(clamp01((Math.min(end, item.charEnd) - item.charStart) / span) * span);

  if (item.str.length === span) {
    if (trimLeft) {
      while (from < to && isWhitespace(item.str.charAt(from))) from += 1;
    }
    if (trimRight) {
      while (to > from && isWhitespace(item.str.charAt(to - 1))) to -= 1;
    }
  }

  return {
    x1: item.x + (from / span) * item.w,
    x2: item.x + (to / span) * item.w,
  };
}

function include(box: Box, x1: number, x2: number, item: LayoutItem): void {
  if (x1 < box.x1) box.x1 = x1;
  if (item.y < box.y1) box.y1 = item.y;
  if (x2 > box.x2) box.x2 = x2;
  if (item.y + item.h > box.y2) box.y2 = item.y + item.h;
}

/**
 * One rect per selected line, sorted by page then y. An empty or reversed
 * range yields no rects.
 */
export function rectsForRange(layout: PaperLayout, start: number, end: number): AnchorRect[] {
  if (end <= start) return [];

  const selected = layout.items
    .filter((item) => item.charEnd > start && item.charStart < end)
    .sort(compareItems);
  const lastIndex = selected.length - 1;

  const rects: AnchorRect[] = [];
  let box: Box | null = null;
  let previous: LayoutItem | null = null;

  const flush = (): void => {
    if (box === null) return;
    rects.push({
      page: box.page,
      x: box.x1 - PADDING,
      y: box.y1 - PADDING,
      w: box.x2 - box.x1 + 2 * PADDING,
      h: box.y2 - box.y1 + 2 * PADDING,
    });
    box = null;
  };

  for (const [index, item] of selected.entries()) {
    const { x1, x2 } = clampedBox(item, start, end, index === 0, index === lastIndex);

    const newLine =
      box === null ||
      previous === null ||
      item.page !== previous.page ||
      Math.abs(item.y - previous.y) > LINE_TOLERANCE * previous.fontSize;

    // Two columns can share a visual line. A word space never reaches two font
    // sizes, so a wider gap is the gutter; a backward x jump inside the line
    // tolerance is the second column starting left again.
    const previousEnd = previous === null ? 0 : previous.x + previous.w;
    const crossesGutter =
      !newLine &&
      previous !== null &&
      (item.x < previous.x || item.x - previousEnd > COLUMN_GAP * previous.fontSize);

    if (newLine || crossesGutter) {
      flush();
      box = { page: item.page, x1, y1: item.y, x2, y2: item.y + item.h };
    } else if (box !== null) {
      include(box, x1, x2, item);
    }

    previous = item;
  }

  flush();
  return rects;
}
