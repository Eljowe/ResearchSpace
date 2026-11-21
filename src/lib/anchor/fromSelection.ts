/**
 * Selection to anchor (TASKS M3-01).
 *
 * The reader hands in the text the pdf.js text layer reported for a user
 * selection. That text is verbatim, so the resolver's exact pass is the normal
 * path; whitespace, line breaks and soft hyphens are already folded by
 * `normalize`. The anchor is built by resolving the quote against the document,
 * never by trusting offsets from the DOM selection.
 *
 * When the quote occurs several times the resolver's contract decides: without
 * a page hint the earliest occurrence wins, and a page hint only reorders
 * candidates (it can never accept a quote that is absent). A null result means
 * the selection spans a join the text layer cannot reproduce; the caller shows
 * "Could not locate that text" rather than storing a broken range.
 */

import { resolveQuote } from './resolve';
import type { AnchorMatch, DocIndex } from './types';

export type SelectionAnchorFailureReason = 'empty-selection' | 'not-located';

export type SelectionAnchorResult =
  | { ok: true; anchor: AnchorMatch }
  | { ok: false; reason: SelectionAnchorFailureReason; message: string };

export interface SelectionAnchorOptions {
  /** 1-based page the selection started on; ranking signal only. */
  pageHint?: number;
}

/** Resolves a selection against `docIndex` into an anchor, or a typed failure. */
export function anchorFromSelection(
  docIndex: DocIndex,
  selectedText: string,
  options?: SelectionAnchorOptions,
): SelectionAnchorResult {
  if (selectedText.trim().length === 0) {
    return {
      ok: false,
      reason: 'empty-selection',
      message: 'Select some text to highlight.',
    };
  }

  const anchor =
    options?.pageHint === undefined
      ? resolveQuote(docIndex, selectedText)
      : resolveQuote(docIndex, selectedText, { pageHint: options.pageHint });

  if (anchor === null) {
    return {
      ok: false,
      reason: 'not-located',
      message: 'Could not locate that text in this PDF.',
    };
  }

  return { ok: true, anchor };
}
