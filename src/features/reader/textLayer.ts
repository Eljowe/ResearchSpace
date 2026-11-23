/**
 * Which text items the reader renders for one page once OCR is in play
 * (TASKS M8-04).
 *
 * A digital page keeps the live pdf.js layer: it is exact, it costs nothing
 * extra, and the extraction is only a cache of the same runs. A page whose text
 * was recognised from an image has no live runs at all, so the canvas falls
 * back to the assembled OCR items carried by the extraction. That fallback is
 * the only use of extraction items here; they are never preferred over live
 * text.
 *
 * The extraction stores `charStart`/`charEnd` against the whole document
 * (`src/lib/ocr/merge.ts` shifts them by the page's start), while the canvas
 * renders page-local items built exactly like `PageCanvas.buildTextLayerItems`:
 * offsets relative to the page's own text, geometry in PDF points, top-left
 * origin. `pageLocalItems` does that conversion and nothing else; no scaling.
 *
 * Pure and synchronous.
 */

import type { LayoutItem } from '../../lib/anchor/types';
import type { ExtractionResult, PageText } from '../../services/pdf/schema';

/** Which layer supplied the items the canvas should render. */
export type TextLayerSource = 'live' | 'extraction' | 'none';

export interface TextLayerDecision {
  /**
   * Items to render, in page-local offsets and PDF points. For a live or empty
   * result this is the caller's own array, not a copy.
   */
  items: readonly LayoutItem[];
  /** `none` means the chosen layer had no items, so nothing should render. */
  source: TextLayerSource;
}

export interface TextLayerInput {
  /** 1-based page number. */
  readonly page: number;
  /** The live pdf.js items for this page, as `buildTextLayerItems` returns them. */
  readonly live: readonly LayoutItem[];
  /** Null while no extraction is available (or it failed). */
  readonly extraction: ExtractionResult | null;
}

function pageRange(extraction: ExtractionResult, page: number): PageText | null {
  if (!Number.isInteger(page) || page < 1 || page > extraction.layout.pageCount) return null;
  const range = extraction.pages[page - 1];
  if (range === undefined || range.page !== page) return null;
  return range;
}

/**
 * The extraction's items for one page with page-local character offsets.
 *
 * An item outside its page's range cannot be placed without lying about its
 * offsets, so it is dropped rather than clamped. An empty result means either
 * the page has no extraction items or the page number is out of range; both
 * leave the caller on the live layer.
 */
export function pageLocalItems(extraction: ExtractionResult, page: number): LayoutItem[] {
  const range = pageRange(extraction, page);
  if (range === null) return [];

  const local: LayoutItem[] = [];
  for (const item of extraction.layout.items) {
    if (item.page !== page) continue;
    if (item.charStart < range.charStart || item.charEnd > range.charEnd) continue;
    const charStart = item.charStart - range.charStart;
    const charEnd = item.charEnd - range.charStart;
    if (charStart < 0 || charEnd < charStart) continue;
    local.push({ ...item, charStart, charEnd });
  }
  return local;
}

/**
 * The items to render for one page and the layer that won.
 *
 * Extraction items are used only when the page's range says `origin: 'ocr'`
 * *and* the extraction actually carries items for it. Every other page,
 * including an OCR page whose items came back empty, renders the live items
 * unchanged so a page never loses its selectable text to a thin cache.
 */
export function selectTextLayerItems(input: TextLayerInput): TextLayerDecision {
  const { extraction, page, live } = input;

  if (extraction !== null && pageRange(extraction, page)?.origin === 'ocr') {
    const items = pageLocalItems(extraction, page);
    if (items.length > 0) return { items, source: 'extraction' };
  }

  return { items: live, source: live.length > 0 ? 'live' : 'none' };
}
