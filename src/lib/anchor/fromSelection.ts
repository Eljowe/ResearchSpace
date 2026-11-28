/**
 * Selection to anchor (TASKS M3-01, M3-04).
 *
 * The reader hands in the text the pdf.js text layer reported for a user
 * selection. That text is verbatim, so the resolver's exact pass is the normal
 * path; whitespace, line breaks and soft hyphens are already folded by
 * `normalize`. The anchor is built by resolving the quote against the document,
 * never by trusting offsets from the DOM selection.
 *
 * A selection is usually longer than the resolver accepts (`resolve` caps a
 * quote at 60 words and 500 characters), so it is split into quote-sized chunks
 * at sentence ends where possible, then commas, then word boundaries. Each
 * chunk is resolved on its own and the chunks are stitched back into one range
 * only when they are contiguous in the document. A single chunk the text layer
 * cannot reproduce (citation glyphs, for example) is skipped, and the result is
 * marked `partial`; the selection's first chunk must resolve, and at least 60%
 * of the chunks must, before an anchor is trusted.
 */

import { QUOTE_MAX_CHARS, QUOTE_MAX_WORDS } from '../text/quoteBounds';
import { resolveQuote } from './resolve';
import type { AnchorMatch, AnchorMethod, AnchorRect, DocIndex } from './types';

export type SelectionAnchorFailureReason = 'empty-selection' | 'not-located';

export type SelectionAnchorResult =
  | { ok: true; anchor: AnchorMatch; partial?: boolean }
  | { ok: false; reason: SelectionAnchorFailureReason; message: string };

export interface SelectionAnchorOptions {
  /** 1-based page the selection started on; ranking signal only. */
  pageHint?: number;
}

/** Whitespace or punctuation between chunks that still counts as contiguous. */
const MAX_MERGE_GAP = 8;
/** At least this many chunks (3 in 5) must resolve before an anchor is trusted. */
const MIN_RESOLVED_NUMERATOR = 3;
const MIN_RESOLVED_DENOMINATOR = 5;
/** Context stored around the merged range, matching `resolve`. */
const CONTEXT_CHARS = 32;

const NOT_LOCATED_MESSAGE =
  "The selection could not be matched to the PDF's text layer. Select a shorter passage, or try a section without citation glyphs.";

const TOKEN_RE = /\S+/gu;
/** A token that closes a sentence, optionally followed by closing quotes. */
const SENTENCE_END_RE = /[.!?][\u2018\u2019\u201C\u201D'")\]]*$/u;
/** A token that closes a clause, a cheaper place to cut than mid-phrase. */
const CLAUSE_END_RE = /[,;:\u2013\u2014-][\u2018\u2019\u201C\u201D'")\]]*$/u;

/** Weakest first: a merged range is only as trustworthy as its worst chunk. */
const METHOD_RANK: Record<AnchorMethod, number> = {
  orphan: 0,
  context: 1,
  fuzzy: 2,
  exact: 3,
};

interface Token {
  text: string;
  start: number;
  end: number;
}

function tokenize(text: string): Token[] {
  const tokens: Token[] = [];
  for (const match of text.matchAll(TOKEN_RE)) {
    const start = match.index;
    tokens.push({ text: match[0], start, end: start + match[0].length });
  }
  return tokens;
}

function collapseWhitespace(text: string): string {
  return text.replace(/\s+/gu, ' ').trim();
}

/**
 * Split a selection into quotes the resolver accepts: at most 60 words and 500
 * characters each, cut at the last sentence end in the window, then the last
 * clause end, then the window's word boundary. Exported for the boundary tests.
 */
export function splitSelection(text: string): string[] {
  const tokens = tokenize(text);
  const chunks: string[] = [];
  let start = 0;

  while (start < tokens.length) {
    const first = tokens[start];
    if (first === undefined) break;

    let end = start + 1;
    while (end < tokens.length) {
      const next = tokens[end];
      if (next === undefined) break;
      if (end - start + 1 > QUOTE_MAX_WORDS) break;
      if (next.end - first.start > QUOTE_MAX_CHARS) break;
      end += 1;
    }

    let cut = end;
    for (const boundary of [SENTENCE_END_RE, CLAUSE_END_RE]) {
      let found = -1;
      for (let index = end - 1; index >= start; index -= 1) {
        const token = tokens[index];
        if (token !== undefined && boundary.test(token.text)) {
          found = index;
          break;
        }
      }
      if (found !== -1) {
        cut = found + 1;
        break;
      }
    }

    const last = tokens[cut - 1];
    if (last !== undefined) chunks.push(text.slice(first.start, last.end));
    start = cut;
  }

  return chunks;
}

/** Two chunks belong to one range when the second starts where the first ended. */
function isContiguous(previous: AnchorMatch, next: AnchorMatch): boolean {
  if (next.page < previous.page) return false;
  const gap = next.charStart - previous.charEnd;
  return gap >= 0 && gap <= MAX_MERGE_GAP;
}

/** The stored quote: the selection, whitespace-folded and cut at a word boundary. */
function quoteForSelection(text: string): string {
  const collapsed = collapseWhitespace(text);
  if (collapsed.length <= QUOTE_MAX_CHARS) return collapsed;

  // The cap counts UTF-16 units; never let the window end on the high surrogate
  // of an astral character, or the stored quote would carry half a pair.
  const lastUnit = collapsed.charCodeAt(QUOTE_MAX_CHARS - 1);
  const room =
    lastUnit >= 0xd800 && lastUnit <= 0xdbff ? QUOTE_MAX_CHARS - 1 : QUOTE_MAX_CHARS;
  const head = collapsed.slice(0, room);
  const boundary = head.lastIndexOf(' ');
  return boundary > 0 ? head.slice(0, boundary) : head;
}

function notLocated(): SelectionAnchorResult {
  return { ok: false, reason: 'not-located', message: NOT_LOCATED_MESSAGE };
}

/** Stitch resolved chunks into one range over `docText`. */
function mergeChunks(
  docIndex: DocIndex,
  selectedText: string,
  first: AnchorMatch,
  rest: AnchorMatch[],
): AnchorMatch {
  const last = rest[rest.length - 1] ?? first;

  const rects: AnchorRect[] = [];
  const seen = new Set<string>();
  for (const match of [first, ...rest]) {
    for (const rect of match.rects) {
      const key = `${rect.page}:${rect.x}:${rect.y}:${rect.w}:${rect.h}`;
      if (seen.has(key)) continue;
      seen.add(key);
      rects.push(rect);
    }
  }

  let method = first.method;
  let confidence = first.confidence;
  for (const match of rest) {
    if (METHOD_RANK[match.method] < METHOD_RANK[method]) method = match.method;
    if (match.confidence < confidence) confidence = match.confidence;
  }

  const charStart = first.charStart;
  const charEnd = last.charEnd;

  return {
    page: docIndex.pageAt(charStart),
    rects,
    charStart,
    charEnd,
    quote: quoteForSelection(selectedText),
    prefix: collapseWhitespace(
      docIndex.docText.slice(Math.max(0, charStart - CONTEXT_CHARS), charStart),
    ),
    suffix: collapseWhitespace(docIndex.docText.slice(charEnd, charEnd + CONTEXT_CHARS)),
    method,
    confidence,
  };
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

  const chunks = splitSelection(selectedText);
  const pageHint = options?.pageHint;
  const resolved: AnchorMatch[] = [];

  for (const [index, chunk] of chunks.entries()) {
    const match =
      pageHint === undefined
        ? resolveQuote(docIndex, chunk)
        : resolveQuote(docIndex, chunk, { pageHint });

    const previous = resolved[resolved.length - 1];
    if (match !== null && (previous === undefined || isContiguous(previous, match))) {
      resolved.push(match);
      continue;
    }

    // The first chunk anchors the selection's start; losing it loses the range.
    if (index === 0) return notLocated();
  }

  const [first, ...rest] = resolved;
  if (first === undefined) return notLocated();
  if (resolved.length * MIN_RESOLVED_DENOMINATOR < chunks.length * MIN_RESOLVED_NUMERATOR) {
    return notLocated();
  }

  const anchor = mergeChunks(docIndex, selectedText, first, rest);
  return resolved.length === chunks.length
    ? { ok: true, anchor }
    : { ok: true, anchor, partial: true };
}
