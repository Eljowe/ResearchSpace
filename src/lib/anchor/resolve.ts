import { normalize } from '../text/normalize';

// Exact-then-fuzzy only; M0.5-01/M0.5-02 add DocIndex, range-to-rect, and re-anchoring.

export interface ResolveOptions {
  /** 1-based page the quote is expected on. Ranks candidates; never accepts or rejects. */
  pageHint?: number;
  /** Maps a normalized-text offset to its page. Required for `pageHint` to rank. */
  pageAt?: (offset: number) => number;
  /** Minimum similarity for a fuzzy match. Defaults to 0.9. */
  minSimilarity?: number;
}

export interface ResolvedQuote {
  /** Offsets into `normalize(doc).norm`. */
  start: number;
  end: number;
  confidence: number;
  method: 'exact' | 'fuzzy';
  /** The document slice that was matched (normalized text). */
  text: string;
}

const DEFAULT_MIN_SIMILARITY = 0.9;
/** Fuzzy windows are searched at +/-20% of the quote length. */
const WINDOW_SCALES = [0.8, 0.85, 0.9, 0.95, 1, 1.05, 1.1, 1.15, 1.2];
/** Edit budget used for the Levenshtein early exit; matches the default threshold with slack. */
const EDIT_BAND = 0.25;
/** Cap on exact occurrences considered, so a pathological document cannot stall the pass. */
const MAX_OCCURRENCES = 50;

interface Token {
  token: string;
  start: number;
  end: number;
}

const TOKEN_RE = /[\p{L}\p{N}][\p{L}\p{N}'_-]*/gu;

function tokenize(text: string): Token[] {
  const tokens: Token[] = [];
  TOKEN_RE.lastIndex = 0;
  let match = TOKEN_RE.exec(text);
  while (match !== null) {
    tokens.push({ token: match[0], start: match.index, end: match.index + match[0].length });
    match = TOKEN_RE.exec(text);
  }
  return tokens;
}

/**
 * Lowercase for case-insensitive comparison. Returns null when lowercasing
 * would change the string length (e.g. "İ", "ß"), because then offsets no
 * longer line up; callers fall back to a case-sensitive comparison.
 */
function lowerSameLength(text: string): string | null {
  const lower = text.toLowerCase();
  return lower.length === text.length ? lower : null;
}

/**
 * Levenshtein distance with an edit budget. Once a row's minimum cost exceeds
 * `cutoff` the result can no longer be within budget, so we bail out early.
 * Returns `cutoff + 1` in that case.
 */
export function levenshtein(a: string, b: string, cutoff: number = Infinity): number {
  if (a === b) return 0;
  if (a.length === 0) return Math.min(b.length, cutoff + 1);
  if (b.length === 0) return Math.min(a.length, cutoff + 1);
  if (Math.abs(a.length - b.length) > cutoff) return cutoff + 1;

  // Keep the second string shorter to bound row memory.
  let left = a;
  let right = b;
  if (right.length > left.length) {
    left = b;
    right = a;
  }

  const width = right.length;
  let prev = new Int32Array(width + 1);
  for (let j = 0; j <= width; j += 1) prev[j] = j;

  for (let i = 1; i <= left.length; i += 1) {
    const cur = new Int32Array(width + 1);
    cur[0] = i;
    let rowMin = i;
    const code = left.charCodeAt(i - 1);

    for (let j = 1; j <= width; j += 1) {
      const cost = code === right.charCodeAt(j - 1) ? 0 : 1;
      const value = Math.min((prev[j] ?? 0) + 1, (cur[j - 1] ?? 0) + 1, (prev[j - 1] ?? 0) + cost);
      cur[j] = value;
      if (value < rowMin) rowMin = value;
    }

    if (rowMin > cutoff) return cutoff + 1;
    prev = cur;
  }

  return prev[width] ?? cutoff + 1;
}

function similarity(a: string, b: string): number {
  if (a === b) return 1;
  const maxLen = Math.max(a.length, b.length);
  if (maxLen === 0) return 1;
  const cutoff = Math.ceil(maxLen * EDIT_BAND);
  const distance = levenshtein(a, b, cutoff);
  return Math.max(0, 1 - distance / maxLen);
}

/**
 * Distance between a candidate offset's page and the hint. Zero when there is
 * no hint (or no page lookup), so ranking falls back to position.
 */
function pageDistance(start: number, opts: ResolveOptions | undefined): number {
  if (opts?.pageHint === undefined || opts.pageAt === undefined) return 0;
  return Math.abs(opts.pageAt(start) - opts.pageHint);
}

function occurrences(haystack: string, needle: string): number[] {
  const positions: number[] = [];
  if (needle.length === 0) return positions;
  let from = 0;
  for (;;) {
    const at = haystack.indexOf(needle, from);
    if (at === -1) return positions;
    positions.push(at);
    if (positions.length >= MAX_OCCURRENCES) return positions;
    from = at + 1;
  }
}

function exactMatch(hay: string, needle: string, opts?: ResolveOptions): ResolvedQuote | null {
  const positions = occurrences(hay, needle);
  const firstPosition = positions[0];
  if (firstPosition === undefined) return null;

  let best = firstPosition;
  let bestDistance = pageDistance(best, opts);
  for (const position of positions) {
    const distance = pageDistance(position, opts);
    if (distance < bestDistance) {
      best = position;
      bestDistance = distance;
    }
  }

  return {
    start: best,
    end: best + needle.length,
    confidence: 1,
    method: 'exact',
    text: hay.slice(best, best + needle.length),
  };
}

interface Candidate {
  start: number;
  end: number;
  score: number;
}

function fuzzyMatch(hay: string, needle: string, opts?: ResolveOptions): ResolvedQuote | null {
  const docTokens = tokenize(hay);
  const quoteTokens = tokenize(needle);
  if (quoteTokens.length === 0 || docTokens.length === 0) return null;

  const threshold = opts?.minSimilarity ?? DEFAULT_MIN_SIMILARITY;
  const seedStarts = new Set<number>();
  const first = quoteTokens[0];
  if (first === undefined) return null;

  for (const size of [4, 3, 2]) {
    if (quoteTokens.length < 2) break;
    const last = quoteTokens[Math.min(size, quoteTokens.length) - 1];
    if (last === undefined || last.end <= first.start) continue;

    const seed = needle.slice(first.start, last.end);
    for (const at of occurrences(hay, seed)) {
      const start = at - first.start;
      if (start >= 0) seedStarts.add(start);
    }
    if (seedStarts.size > 0) break;
  }

  if (seedStarts.size === 0) return null;

  const quoteLength = needle.length;
  const lengths = new Set<number>();
  for (const scale of WINDOW_SCALES) {
    lengths.add(Math.max(1, Math.round(quoteLength * scale)));
  }

  let best: Candidate | null = null;

  for (const start of seedStarts) {
    for (const length of lengths) {
      const end = Math.min(hay.length, start + length);
      const window = hay.slice(start, end);
      if (window.length === 0) continue;

      const score = similarity(needle, window);
      if (score < threshold) continue;

      if (
        best === null ||
        score > best.score + 1e-9 ||
        (Math.abs(score - best.score) <= 1e-9 &&
          pageDistance(start, opts) < pageDistance(best.start, opts))
      ) {
        best = { start, end, score };
      }
    }
  }

  if (best === null) return null;
  return {
    start: best.start,
    end: best.end,
    confidence: Math.round(best.score * 1000) / 1000,
    method: 'fuzzy',
    text: hay.slice(best.start, best.end),
  };
}

/**
 * Locate `quote` in `doc`. Exact match on normalized text first (case
 * insensitive), then a fuzzy windowed search seeded by the quote's first four
 * tokens. `pageHint` only re-ranks candidates that already pass the exact or
 * fuzzy test; it can never accept or reject a match.
 *
 * Returned offsets index the normalized document text.
 */
export function resolveQuote(
  doc: string,
  quote: string,
  opts?: ResolveOptions,
): ResolvedQuote | null {
  const docText = normalize(doc).norm;
  const quoteText = normalize(quote).norm;
  if (docText.length === 0 || quoteText.length === 0) return null;

  const docLower = lowerSameLength(docText);
  const quoteLower = lowerSameLength(quoteText);
  const hay = docLower ?? docText;
  const needle = quoteLower ?? quoteText;

  const exact = exactMatch(hay, needle, opts);
  if (exact !== null) {
    return { ...exact, text: docText.slice(exact.start, exact.end) };
  }

  const fuzzy = fuzzyMatch(hay, needle, opts);
  if (fuzzy !== null) return { ...fuzzy, text: docText.slice(fuzzy.start, fuzzy.end) };

  return null;
}
