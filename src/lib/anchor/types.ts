/** Geometry and anchor types, in PDF points (1/72 inch), origin top-left. */

import type { MappingSegment } from '../text/normalize';

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** A rectangle placed on a page of the source PDF. */
export interface AnchorRect {
  page: number;
  x: number;
  y: number;
  w: number;
  h: number;
}

export type AnchorMethod = 'exact' | 'fuzzy' | 'context' | 'orphan';

/** One text layer item: a run of text, its box and its range in `docText`. */
export interface LayoutItem {
  page: number;
  x: number;
  y: number;
  w: number;
  h: number;
  str: string;
  charStart: number;
  charEnd: number;
  fontSize: number;
  bold: boolean;
}

export interface PageLayout {
  page: number;
  width: number;
  height: number;
}

export interface PaperLayout {
  pageCount: number;
  pages: PageLayout[];
  /** Ordered by `charStart`; the resolver's `pageAt` binary-searches this. */
  items: LayoutItem[];
}

/**
 * A document prepared for resolution: original text, normalised text with its
 * segment map, the text layer layout, and an offset -> page lookup.
 */
export interface DocIndex {
  docText: string;
  norm: string;
  segments: MappingSegment[];
  layout: PaperLayout;
  /** 1-based page containing an offset into `docText`. */
  pageAt(origOffset: number): number;
}

/**
 * One resolved quote. `charStart`/`charEnd` index `docText` (original
 * offsets); `quote` is the verbatim document text covered by that range.
 */
export interface AnchorMatch {
  page: number;
  rects: AnchorRect[];
  charStart: number;
  charEnd: number;
  quote: string;
  prefix: string;
  suffix: string;
  method: AnchorMethod;
  /** exact 1.0, fuzzy = similarity (3dp), context 0.75, orphan 0. */
  confidence: number;
}

/**
 * A quote located inside one page of one source. Kept for the annotation
 * store; `AnchorMatch` is what the resolver returns.
 */
export interface Anchor {
  sourceId: string;
  page: number;
  rects: Rect[];
  quote: string;
  /** ~32 characters before the quote, for re-anchoring on re-import. */
  prefix: string;
  /** ~32 characters after the quote. */
  suffix: string;
  charStart: number;
  charEnd: number;
  method: AnchorMethod;
  /** 0..1; 1 for exact matches. */
  confidence: number;
}

export interface PageText {
  page: number;
  text: string;
}

export function unionRect(a: Rect, b: Rect): Rect {
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  return {
    x,
    y,
    w: Math.max(a.x + a.w, b.x + b.w) - x,
    h: Math.max(a.y + a.h, b.y + b.h) - y,
  };
}
