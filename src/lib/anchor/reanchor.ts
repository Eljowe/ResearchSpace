/**
 * Re-anchoring: keep a stored anchor attached to its quote after re-extraction.
 *
 * ARCHITECTURE section 7.5. An anchor stores the verbatim quote plus 32
 * characters of context on each side. A new extraction may shift every offset,
 * re-wrap lines, or drop a paragraph, so the stored offsets are not trusted;
 * the words are.
 *
 *   1. exact:   the stored quote verbatim in the new normalised text. An
 *               ambiguous quote takes the earliest occurrence, as in 7.1.
 *   2. context: the stored prefix found exactly, then the stored suffix within
 *               `expected_len * 1.5` characters of the prefix's end, and the
 *               text between them at >= 0.90 similarity to the stored quote.
 *               Method `context`, confidence 0.75. Stored context is original
 *               text, so a hyphen broken across a line (`atten- tion`) is also
 *               tried rejoined (`attention`), the form the normaliser keeps.
 *   3. orphan:  neither worked. The claim is never dropped or hidden: the
 *               caller stores the outcome with `orphanedAt` and a reason, and
 *               the UI offers "Locate manually".
 *
 * Reasons, so the UI can say what actually happened:
 * - `no-exact`      the quote is absent and the anchor carries no context to
 *                   search (an empty prefix or suffix), so nothing else could
 *                   have matched.
 * - `no-context`    context was searched but the prefix, or a suffix inside the
 *                   window, was not found: the surrounding text changed.
 * - `quote-missing` the context was located but the text between prefix and
 *                   suffix is below 0.90 similarity: the quoted words are gone.
 *
 * Synchronous, deterministic and free of I/O, like the resolver. `now` is
 * injectable so tests and evals can compare outcomes exactly.
 */

import { normalize, origRangeFor } from '../text/normalize';
import { distance } from './levenshtein';
import { rectsForRange } from './rects';
import type { AnchorMatch, AnchorMethod, AnchorRect, DocIndex } from './types';

/**
 * The persisted anchor shape of ARCHITECTURE 7.4 and the `anchors` row in
 * DATA-MODEL: `page`, the char offsets and `sectionId` are nullable because an
 * orphan keeps none of them. Not `Anchor` from `types.ts`: that one is the
 * in-memory annotation geometry (rects without pages, no section), and the two
 * would drift if merged.
 */
export interface StoredAnchor {
  sourceId: string;
  page: number | null;
  rects: AnchorRect[];
  quote: string;
  /** Up to 32 original characters before the quote, whitespace-collapsed. */
  prefix: string;
  /** Up to 32 original characters after the quote, whitespace-collapsed. */
  suffix: string;
  method: AnchorMethod;
  confidence: number;
  charStart: number | null;
  charEnd: number | null;
  sectionId: string | null;
}

export type ReanchorOutcome =
  | { status: 'reanchored'; method: 'exact' | 'context'; match: AnchorMatch }
  | {
      status: 'orphan';
      orphanedAt: string;
      reason: 'no-exact' | 'no-context' | 'quote-missing';
    };

export interface ReanchorOptions {
  /** Fixed clock for tests and evals; defaults to the current time. */
  now?: Date;
}

/** Context characters stored on each side, as `resolveQuote` stores them. */
const CONTEXT_CHARS = 32;
/** The suffix must start within this multiple of the stored quote's length. */
const CONTEXT_WINDOW_FACTOR = 1.5;
const MIN_SIMILARITY = 0.9;
const CONTEXT_CONFIDENCE = 0.75;
/** Prefix occurrences considered before giving up, per 7.1's exact cap. */
const MAX_PREFIX_OCCURRENCES = 50;
/** Suffix occurrences scored per prefix occurrence. */
const MAX_SUFFIX_CANDIDATES = 20;
const EPSILON = 1e-9;

interface Span {
  start: number;
  end: number;
}

interface ContextCandidate extends Span {
  similarity: number;
}

type ContextSearch =
  | { kind: 'found'; candidate: ContextCandidate }
  | { kind: 'none'; reason: 'no-context' | 'quote-missing' };

function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

const WHITESPACE = /\s/u;

/** First index at or after `index` that is not whitespace. */
function skipForward(text: string, index: number): number {
  let at = index;
  while (at < text.length && WHITESPACE.test(text.charAt(at))) at += 1;
  return at;
}

/** Last index at or before `index` that follows non-whitespace. */
function skipBackward(text: string, index: number): number {
  let at = index;
  while (at > 0 && WHITESPACE.test(text.charAt(at - 1))) at -= 1;
  return at;
}

/** Occurrences of `needle` in `haystack`, earliest first, capped. */
function occurrences(haystack: string, needle: string, cap: number): Span[] {
  const spans: Span[] = [];
  if (needle.length === 0) return spans;

  let from = 0;
  while (spans.length < cap) {
    const at = haystack.indexOf(needle, from);
    if (at === -1) break;
    spans.push({ start: at, end: at + needle.length });
    from = at + 1;
  }
  return spans;
}

/**
 * Project a normalised range back onto the original text and build the match.
 * Mirrors the private `buildMatch` in `resolve.ts` so a re-anchored match has
 * exactly the shape the next re-extraction expects to read back.
 */
function matchForSpan(
  doc: DocIndex,
  span: Span,
  method: AnchorMethod,
  confidence: number,
): AnchorMatch {
  const orig = origRangeFor(span, doc.segments);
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

/** Stored quote length in the new document's own terms. */
function expectedLength(anchor: StoredAnchor, quoteNorm: string): number {
  if (anchor.charStart !== null && anchor.charEnd !== null) {
    const stored = anchor.charEnd - anchor.charStart;
    if (stored > 0) return stored;
  }
  return quoteNorm.length;
}

/**
 * Search forms of a stored context fragment.
 *
 * The stored prefix/suffix are original characters with whitespace collapsed,
 * so a word hyphenated across a line reads `atten- tion` there while the
 * document's normalised text reads `attention`. The literal form is tried
 * first; the second form removes a hyphen-plus-space, mirroring the normaliser's
 * broken-line rejoin, so real anchors keep their context instead of orphaning.
 */
function contextVariants(context: string): string[] {
  if (context.trim().length === 0) return [];

  const literal = normalize(context).norm;
  const rejoined = normalize(context.replace(/-\s+/gu, '')).norm;

  const variants: string[] = [];
  if (literal.length > 0) variants.push(literal);
  if (rejoined.length > 0 && rejoined !== literal) variants.push(rejoined);
  return variants;
}

/**
 * Similarity between the stored quote and one window of the new normalised
 * text, or 0 when it cannot reach the acceptance threshold.
 */
function windowSimilarity(norm: string, quoteNorm: string, start: number, end: number): number {
  const maxLen = Math.max(quoteNorm.length, end - start);
  if (maxLen === 0) return 0;
  // distance <= (1 - minSimilarity) * maxLen is exactly sim >= 0.90.
  const allowed = Math.floor((1 - MIN_SIMILARITY) * maxLen + EPSILON);
  const edits = distance(quoteNorm, norm.slice(start, end), allowed);
  return edits > allowed ? 0 : 1 - edits / maxLen;
}

/** Higher similarity wins; an exact tie goes to the earliest start. */
function preferred(
  current: ContextCandidate | null,
  candidate: ContextCandidate,
): ContextCandidate {
  if (current === null) return candidate;
  if (candidate.similarity > current.similarity + EPSILON) return candidate;
  if (
    Math.abs(candidate.similarity - current.similarity) <= EPSILON &&
    candidate.start < current.start
  ) {
    return candidate;
  }
  return current;
}

/**
 * Pass 2: prefix/suffix context. The prefix is anchored exactly, the suffix is
 * searched inside the window, and the middle is compared to the stored quote
 * with a banded edit distance. The best accepted candidate wins; a tie goes to
 * the earliest start.
 *
 * A re-extraction that inserts page furniture can split the quote from one of
 * its guards (a running header lands between a quote at a page edge and the
 * context on the other side). The surviving guard still locates the quote: take
 * `expected_len` characters after the prefix, or before the suffix, and accept
 * them at the same 0.90 similarity. Two-sided context always wins when both
 * guards survive.
 */
function searchContext(
  next: DocIndex,
  quoteNorm: string,
  prefixVariants: readonly string[],
  suffixVariants: readonly string[],
  length: number,
): ContextSearch {
  const suffixLength = Math.max(0, ...suffixVariants.map((variant) => variant.length));
  const limit = Math.max(suffixLength, Math.ceil(length * CONTEXT_WINDOW_FACTOR));

  let best: ContextCandidate | null = null;
  let oneSided: ContextCandidate | null = null;
  let sawPrefix = false;
  let sawSuffixInWindow = false;

  for (const prefixNorm of prefixVariants) {
    const prefixes = occurrences(next.norm, prefixNorm, MAX_PREFIX_OCCURRENCES);
    if (prefixes.length > 0) sawPrefix = true;

    for (const prefix of prefixes) {
      // The stored context is whitespace-collapsed and trimmed, so the quote
      // itself starts at the first non-space after the prefix and ends at the
      // last non-space before the suffix. Trimming keeps the recovered range on
      // the words instead of the line break that used to sit there.
      const start = skipForward(next.norm, prefix.end);

      // Prefix-only: the quote is what follows the prefix, of its stored length.
      if (start < next.norm.length) {
        const end = skipBackward(next.norm, Math.min(next.norm.length, start + length));
        const similarity = windowSimilarity(next.norm, quoteNorm, start, end);
        if (similarity >= MIN_SIMILARITY)
          oneSided = preferred(oneSided, { start, end, similarity });
      }

      for (const suffixNorm of suffixVariants) {
        let tried = 0;
        let at = next.norm.indexOf(suffixNorm, prefix.end);

        while (at !== -1 && tried < MAX_SUFFIX_CANDIDATES) {
          tried += 1;
          if (at - start > limit) break;
          sawSuffixInWindow = true;

          const end = skipBackward(next.norm, at);
          const similarity = windowSimilarity(next.norm, quoteNorm, start, end);
          if (similarity >= MIN_SIMILARITY) {
            best = preferred(best, { start, end, similarity });
          }

          at = next.norm.indexOf(suffixNorm, at + 1);
        }
      }
    }
  }

  // Suffix-only: a surviving suffix locates the quote that ends just before it.
  if (best === null && oneSided === null) {
    for (const suffixNorm of suffixVariants) {
      let tried = 0;
      let at = next.norm.indexOf(suffixNorm);
      while (at !== -1 && tried < MAX_PREFIX_OCCURRENCES) {
        tried += 1;
        const end = skipBackward(next.norm, at);
        const start = skipForward(next.norm, Math.max(0, end - length));
        const similarity = windowSimilarity(next.norm, quoteNorm, start, end);
        if (similarity >= MIN_SIMILARITY) {
          oneSided = preferred(oneSided, { start, end, similarity });
        }
        at = next.norm.indexOf(suffixNorm, at + 1);
      }
    }
  }

  const found = best ?? oneSided;
  if (found !== null) return { kind: 'found', candidate: found };
  if (!sawPrefix) return { kind: 'none', reason: 'no-context' };
  // A suffix was seen on the spot but the words between it and the prefix had
  // changed too much; without one, the surrounding text itself moved.
  return { kind: 'none', reason: sawSuffixInWindow ? 'quote-missing' : 'no-context' };
}

/**
 * Re-resolve a stored anchor against a new extraction of the same source.
 *
 * Returns exactly one outcome per anchor: a re-anchored match (method `exact`
 * or `context`) or an orphan with an ISO-8601 UTC timestamp and a reason. The
 * caller stores orphans; this function never decides that a claim is gone.
 */
export function reanchor(
  anchor: StoredAnchor,
  next: DocIndex,
  opts: ReanchorOptions = {},
): ReanchorOutcome {
  const orphanedAt = (): string => (opts.now ?? new Date()).toISOString();
  const orphan = (reason: 'no-exact' | 'no-context' | 'quote-missing'): ReanchorOutcome => ({
    status: 'orphan',
    orphanedAt: orphanedAt(),
    reason,
  });

  const quoteNorm = normalize(anchor.quote).norm;
  if (quoteNorm.length === 0) return orphan('quote-missing');

  // Pass 1: the quote itself, no page hint, so an ambiguous quote takes the
  // earliest occurrence exactly as ARCHITECTURE 7.1 documents.
  const exact = occurrences(next.norm, quoteNorm, 1);
  const first = exact[0];
  if (first !== undefined) {
    return { status: 'reanchored', method: 'exact', match: matchForSpan(next, first, 'exact', 1) };
  }

  const prefixVariants = contextVariants(anchor.prefix);
  const suffixVariants = contextVariants(anchor.suffix);
  if (prefixVariants.length === 0 || suffixVariants.length === 0) return orphan('no-exact');

  // Pass 2: context around the quote.
  const search = searchContext(
    next,
    quoteNorm,
    prefixVariants,
    suffixVariants,
    expectedLength(anchor, quoteNorm),
  );
  if (search.kind === 'none') return orphan(search.reason);

  const match = matchForSpan(
    next,
    { start: search.candidate.start, end: search.candidate.end },
    'context',
    CONTEXT_CONFIDENCE,
  );
  return { status: 'reanchored', method: 'context', match };
}
