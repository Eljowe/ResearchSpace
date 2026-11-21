/** Geometry and anchor types, in PDF points (1/72 inch), origin top-left. */

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export type AnchorMethod = 'exact' | 'fuzzy';

/**
 * A quote located inside one page of one source. The quote is stored in raw
 * document text; `charStart`/`charEnd` index the normalized document text.
 * `rects` come from the PDF text layer (empty until a real viewer exists).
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
