/**
 * Exact-then-fuzzy quote resolution against a `DocIndex`.
 *
 * The page hint from the model is a ranking signal only: it can reorder
 * candidates but never accept or reject one. Everything here is synchronous,
 * allocation-conscious and free of I/O, so it can run inside the anchor job or
 * a worker.
 */

import { normalize, origRangeFor } from '../text/normalize';
import { QUOTE_MAX_CHARS, QUOTE_MAX_WORDS } from '../text/quoteBounds';
import { distance } from './levenshtein';
import { rectsForRange } from './rects';
import type { AnchorMatch, AnchorMethod, DocIndex } from './types';

/** Exact occurrences considered before ranking, per ARCHITECTURE 7.1. */
const MAX_EXACT_OCCURRENCES = 50;
/** Fuzzy seeds evaluated per resolution, per ARCHITECTURE 7.2. */
const MAX_FUZZY_SEEDS = 200;
const DEFAULT_MIN_SIMILARITY = 0.9;
/** Context stored around a match for re-anchoring. */
const CONTEXT_CHARS = 32;
/** Candidate window sizes as a multiple of the quote's token count. */
const WINDOW_FACTORS = [0.8, 0.9, 1.0, 1.1, 1.2] as const;
const EPSILON = 1e-9;

interface Token {
  text: string;
  start: number;
  end: number;
}

export interface Span {
  start: number;
  end: number;
}

interface FuzzyCandidate extends Span {
  similarity: number;
  pageDistance: number;
}

const TOKEN_RE = /\S+/gu;

/** Whitespace tokens with their spans in the source string. */
function tokenize(text: string): Token[] {
  const tokens: Token[] = [];
  for (const match of text.matchAll(TOKEN_RE)) {
    const start = match.index;
    tokens.push({ text: match[0], start, end: start + match[0].length });
  }
  return tokens;
}

/**
 * `doc.norm`'s tokens, memoised per `DocIndex`. A brief resolves many quotes
 * against one document and the fuzzy pass needs the whole token stream, so
 * re-tokenising the document for every quote dominated resolution latency.
 *
 * Exported for the resolver's tests; production reaches it through
 * `resolveQuote`. The key is the `DocIndex` object itself, so a rebuilt index
 * starts a fresh cache and a collected one takes its tokens with it.
 */
const tokenCache = new WeakMap<DocIndex, Token[]>();

export function tokensForDoc(doc: DocIndex): Token[] {
  const cached = tokenCache.get(doc);
  if (cached !== undefined) return cached;
  const tokens = tokenize(doc.norm);
  tokenCache.set(doc, tokens);
  return tokens;
}

/** Backstop for quotes brief validation already caps at the same bounds. */
function isOverlong(rawQuote: string, normalizedQuote: string): boolean {
  if (rawQuote.length > QUOTE_MAX_CHARS) return true;
  return tokenize(normalizedQuote).length > QUOTE_MAX_WORDS;
}

function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function pageDistance(doc: DocIndex, origOffset: number, pageHint: number | undefined): number {
  if (pageHint === undefined) return 0;
  return Math.abs(doc.pageAt(origOffset) - pageHint);
}

/**
 * All exact occurrences of `quote` in the normalised text, as offsets into
 * `doc.norm`, capped at `cap` (default 50). Exposed so the UI can show other
 * occurrences of an ambiguous quote; empty or overlong quotes return nothing.
 */
export function findAllExact(
  doc: DocIndex,
  quote: string,
  cap: number = MAX_EXACT_OCCURRENCES,
): Span[] {
  const needle = normalize(quote).norm;
  if (needle.length === 0 || isOverlong(quote, needle)) return [];

  const limit = Math.max(0, Math.floor(cap));
  if (limit === 0) return [];

  const spans: Span[] = [];
  let from = 0;
  while (spans.length < limit) {
    const at = doc.norm.indexOf(needle, from);
    if (at === -1) break;
    spans.push({ start: at, end: at + needle.length });
    from = at + 1;
  }
  return spans;
}

/** Map a token index to its position in the `\u0001`-joined token stream. */
function tokenIndexAt(starts: Int32Array, offset: number): number {
  let low = 0;
  let high = starts.length - 1;
  let best = -1;
  while (low <= high) {
    const mid = (low + high) >>> 1;
    const value = starts[mid];
    if (value === undefined) break;
    if (value <= offset) {
      best = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return best;
}

/**
 * Token indices to try as fuzzy window starts.
 *
 * Four or more quote tokens: search the doc token stream for tokens 0-3 joined
 * with `\u0001` (token-boundary safe) and take the first 200 hits. Fewer than
 * four tokens: every token is a candidate start, sampled evenly down to the
 * 200-seed budget so a long document is still covered end to end.
 */
function seedIndices(docTokens: Token[], quoteTokens: Token[]): number[] {
  const seeds: number[] = [];
  if (docTokens.length === 0) return seeds;

  if (quoteTokens.length < 4) {
    const step = Math.max(1, Math.ceil(docTokens.length / MAX_FUZZY_SEEDS));
    for (let index = 0; index < docTokens.length && seeds.length < MAX_FUZZY_SEEDS; index += step) {
      seeds.push(index);
    }
    return seeds;
  }

  const head = quoteTokens
    .slice(0, 4)
    .map((token) => token.text)
    .join('\u0001');

  const parts: string[] = [];
  const starts = new Int32Array(docTokens.length);
  let offset = 0;
  for (let index = 0; index < docTokens.length; index += 1) {
    const token = docTokens[index];
    if (token === undefined) continue;
    starts[index] = offset;
    parts.push(token.text);
    offset += token.text.length;
    if (index < docTokens.length - 1) offset += 1;
  }
  const joined = parts.join('\u0001');

  let from = 0;
  while (seeds.length < MAX_FUZZY_SEEDS) {
    const at = joined.indexOf(head, from);
    if (at === -1) break;
    const index = tokenIndexAt(starts, at);
    if (index !== -1 && starts[index] === at) seeds.push(index);
    from = at + 1;
  }
  return seeds;
}

/**
 * Fuzzy pass: seeded token windows of five sizes, each scored with a banded
 * edit distance. Keeps the best window at or above `minSimilarity`.
 */
function fuzzyMatch(
  doc: DocIndex,
  quote: string,
  quoteTokens: Token[],
  pageHint: number | undefined,
  minSimilarity: number,
): FuzzyCandidate | null {
  const docTokens = tokensForDoc(doc);
  if (docTokens.length === 0) return null;

  const seeds = seedIndices(docTokens, quoteTokens);
  let best: FuzzyCandidate | null = null;

  for (const seed of seeds) {
    for (const factor of WINDOW_FACTORS) {
      const tokenCount = Math.max(1, Math.round(quoteTokens.length * factor));
      // The spec leaves `j` past the last token undefined; clamp so a quote at
      // the end of the document still gets its longest window.
      const afterLast = Math.min(docTokens.length, seed + tokenCount);
      if (afterLast <= seed) continue;

      const first = docTokens[seed];
      const last = docTokens[afterLast - 1];
      if (first === undefined || last === undefined) continue;

      const start = first.start;
      const end = last.end;
      const window = doc.norm.slice(start, end);
      if (window.length === 0) continue;

      const maxLen = Math.max(quote.length, window.length);
      // distance <= (1 - minSimilarity) * maxLen is exactly sim >= minSimilarity.
      const allowed = Math.floor((1 - minSimilarity) * maxLen + EPSILON);
      if (allowed < 0) continue;

      const edits = distance(quote, window, allowed);
      if (edits > allowed) continue;

      const score = 1 - edits / maxLen;
      if (score < minSimilarity - EPSILON) continue;

      const origStart = origRangeFor({ start, end }, doc.segments).start;
      const hintDistance = pageDistance(doc, origStart, pageHint);

      if (best !== null) {
        const delta = score - best.similarity;
        if (delta < -EPSILON) continue;
        if (Math.abs(delta) <= EPSILON) {
          if (hintDistance > best.pageDistance) continue;
          if (hintDistance === best.pageDistance && start >= best.start) continue;
        }
      }

      best = { start, end, similarity: score, pageDistance: hintDistance };
    }
  }

  return best;
}

/** Project a normalised range back onto the original text and build the match. */
function buildMatch(
  doc: DocIndex,
  normRange: Span,
  method: AnchorMethod,
  confidence: number,
): AnchorMatch {
  const orig = origRangeFor(normRange, doc.segments);
  return {
    page: doc.pageAt(orig.start),
    rects: rectsForRange(doc.layout, orig.start, orig.end),
    charStart: orig.start,
    charEnd: orig.end,
    quote: doc.docText.slice(orig.start, orig.end),
    prefix: collapseWhitespace(
      doc.docText.slice(Math.max(0, orig.start - CONTEXT_CHARS), orig.start),
    ),
    suffix: collapseWhitespace(doc.docText.slice(orig.end, orig.end + CONTEXT_CHARS)),
    method,
    confidence,
  };
}

/**
 * Locate `quote` in `doc`. Exact matches on the normalised text win outright;
 * only when there are none does the seeded fuzzy pass run.
 */
export function resolveQuote(
  doc: DocIndex,
  quote: string,
  opts?: { pageHint?: number; minSimilarity?: number },
): AnchorMatch | null {
  const needle = normalize(quote).norm;
  if (needle.length === 0 || isOverlong(quote, needle)) return null;

  const pageHint = opts?.pageHint;
  const exact = findAllExact(doc, quote);

  if (exact.length > 0) {
    let best: Span | null = null;
    let bestDistance = Number.POSITIVE_INFINITY;

    for (const span of exact) {
      const origStart = origRangeFor(span, doc.segments).start;
      const hintDistance = pageDistance(doc, origStart, pageHint);
      if (
        best === null ||
        hintDistance < bestDistance ||
        (hintDistance === bestDistance && span.start < best.start)
      ) {
        best = span;
        bestDistance = hintDistance;
      }
    }

    if (best !== null) return buildMatch(doc, best, 'exact', 1);
  }

  const minSimilarity = opts?.minSimilarity ?? DEFAULT_MIN_SIMILARITY;
  if (minSimilarity > 1) return null;

  const fuzzy = fuzzyMatch(doc, needle, tokenize(needle), pageHint, minSimilarity);
  if (fuzzy === null) return null;

  return buildMatch(
    doc,
    { start: fuzzy.start, end: fuzzy.end },
    'fuzzy',
    Math.round(fuzzy.similarity * 1000) / 1000,
  );
}
