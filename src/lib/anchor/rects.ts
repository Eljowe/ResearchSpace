/**
 * Maps a range in `docText` to the rectangles of the text layer items it
 * covers. Items on the same visual line are unioned; every line on every page
 * becomes one `AnchorRect`, padded by 1 pt so thin glyph boxes stay visible.
 */

import type { AnchorRect, LayoutItem, PaperLayout } from './types';

const PADDING = 1;
/** A vertical jump larger than this fraction of the font size starts a line. */
const LINE_TOLERANCE = 0.5;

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

function include(box: Box, item: LayoutItem): void {
  if (item.x < box.x1) box.x1 = item.x;
  if (item.y < box.y1) box.y1 = item.y;
  if (item.x + item.w > box.x2) box.x2 = item.x + item.w;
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

  for (const item of selected) {
    const newLine =
      box === null ||
      previous === null ||
      item.page !== previous.page ||
      Math.abs(item.y - previous.y) > LINE_TOLERANCE * previous.fontSize;

    if (newLine) {
      flush();
      box = { page: item.page, x1: item.x, y1: item.y, x2: item.x + item.w, y2: item.y + item.h };
    } else if (box !== null) {
      include(box, item);
    }

    previous = item;
  }

  flush();
  return rects;
}
