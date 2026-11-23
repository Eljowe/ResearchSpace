/**
 * Recognition-quality metrics for the OCR eval (TASKS M8-06).
 *
 * Pure and synchronous: no I/O, clock or randomness, so a number here is a
 * property of the two texts compared, not of the harness that read them.
 *
 * Both sides of every comparison go through `normalize()` — the app's matching
 * pipeline — so WER and CER describe the text anchors and briefs actually see.
 * That threshold is deliberate: curly quotes, ligatures and broken-line hyphens
 * are reconciled because the app reconciles them, while case, punctuation and
 * word breaks still count as errors, because the anchor resolver cannot forgive
 * them either. Do not add lowercasing or punctuation stripping here: it would
 * make the eval look better than the product is.
 *
 * Character and word edit distances reuse the anchor layer's implementations
 * (`levenshtein.ts` for code units, a token kernel below for words) rather than
 * a second definition of "wrong".
 */

import { distance } from '../anchor/levenshtein';
import { resolveQuote } from '../anchor/resolve';
import type { DocIndex } from '../anchor/types';
import { normalize } from '../text/normalize';

export interface ErrorRate {
  /** Edit operations (substitutions + insertions + deletions), never capped. */
  readonly errors: number;
  /** Reference length: words for WER, UTF-16 code units for CER. */
  readonly length: number;
  /**
   * `errors / length`, capped at 1 so a garbage hypothesis reads as total
   * failure instead of >100%. Both sides empty is 0, not NaN.
   */
  readonly rate: number;
}

/** The normalised form metrics compare: exactly what an anchor quote is matched against. */
export function normaliseForMetrics(text: string): string {
  return normalize(text).norm;
}

const WORD_RE = /\S+/gu;

function wordsOf(text: string): string[] {
  return text.match(WORD_RE) ?? [];
}

function rateOf(errors: number, length: number): number {
  if (length === 0) return errors === 0 ? 0 : 1;
  const rate = errors / length;
  return rate > 1 ? 1 : rate;
}

/**
 * Levenshtein distance over token arrays. Rows are the reference, columns the
 * hypothesis; only two rows of `Int32Array` are live, so a page costs O(min)
 * memory. `over` is the unreachable sentinel `noUncheckedIndexedAccess` wants
 * (every index used is in range).
 */
function tokenDistance(reference: readonly string[], hypothesis: readonly string[]): number {
  const rows = reference.length;
  const cols = hypothesis.length;
  if (rows === 0) return cols;
  if (cols === 0) return rows;

  const over = rows + cols;
  let previous = new Int32Array(cols + 1);
  let current = new Int32Array(cols + 1);
  for (let j = 0; j <= cols; j += 1) previous[j] = j;

  for (let i = 1; i <= rows; i += 1) {
    current[0] = i;
    const referenceWord = reference[i - 1];
    for (let j = 1; j <= cols; j += 1) {
      const cost = referenceWord === hypothesis[j - 1] ? 0 : 1;
      const removed = (previous[j] ?? over) + 1;
      const inserted = (current[j - 1] ?? over) + 1;
      const substituted = (previous[j - 1] ?? over) + cost;
      let value = removed < inserted ? removed : inserted;
      if (substituted < value) value = substituted;
      current[j] = value;
    }
    const swap = previous;
    previous = current;
    current = swap;
  }

  return previous[cols] ?? over;
}

/** Word error rate over whitespace tokens of the normalised texts. */
export function wordErrorRate(reference: string, hypothesis: string): ErrorRate {
  const referenceWords = wordsOf(normaliseForMetrics(reference));
  const hypothesisWords = wordsOf(normaliseForMetrics(hypothesis));
  const errors = tokenDistance(referenceWords, hypothesisWords);
  return { errors, length: referenceWords.length, rate: rateOf(errors, referenceWords.length) };
}

/** Character error rate over UTF-16 code units of the normalised texts. */
export function characterErrorRate(reference: string, hypothesis: string): ErrorRate {
  const referenceText = normaliseForMetrics(reference);
  const hypothesisText = normaliseForMetrics(hypothesis);
  const errors = distance(referenceText, hypothesisText);
  return { errors, length: referenceText.length, rate: rateOf(errors, referenceText.length) };
}

/**
 * Sum several rates into one, as a page-by-page comparison must: errors and
 * reference lengths add, and the rate is recomputed from the totals rather than
 * averaged, so a short page cannot outweigh a long one.
 */
export function combineErrorRates(rates: readonly ErrorRate[]): ErrorRate {
  let errors = 0;
  let length = 0;
  for (const rate of rates) {
    errors += rate.errors;
    length += rate.length;
  }
  return { errors, length, rate: rateOf(errors, length) };
}

/** Shortest sentence worth anchoring; below this a fuzzy window is mostly context. */
export const MIN_SENTENCE_CHARS = 40;
/** Longest sentence sampled; beyond this one sentence is a paragraph, not a quote. */
export const MAX_SENTENCE_CHARS = 240;
/**
 * `resolveQuote` refuses a quote over 35 words for reasons that have nothing to
 * do with OCR, so a sample it would refuse is not a valid anchor probe.
 */
const MAX_SENTENCE_WORDS = 35;

/** A sentence end, or a blank line (a heading or paragraph with no full stop). */
const SENTENCE_BOUNDARY = /[.!?]+["'\u2019\u201D)\]]*(?=\s|$)|\n[ \t]*\n/gu;
const WHITESPACE_RUN = /\s+/gu;

function collapseWhitespace(text: string): string {
  return text.replace(WHITESPACE_RUN, ' ').trim();
}

/**
 * FNV-1a 32-bit. A stable hash is required: the sample must be the same set on
 * every run and platform, which a locale-dependent or engine-dependent hash
 * cannot promise.
 */
function stableHash(value: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function sentencesOf(text: string): string[] {
  const sentences: string[] = [];
  let start = 0;
  for (const match of text.matchAll(SENTENCE_BOUNDARY)) {
    const end = match.index + match[0].length;
    sentences.push(text.slice(start, end));
    start = end;
  }
  sentences.push(text.slice(start));
  return sentences;
}

/**
 * Deterministically choose up to `limit` sentences from a reference text.
 *
 * Sentences are whitespace-collapsed, deduplicated and kept only when they are
 * 40-240 characters and short enough for `resolveQuote` (<= 35 words). The kept
 * set is ordered by a stable hash of the sentence, so the same text always
 * yields the same sample in the same order regardless of run or platform;
 * `limit` selects a prefix of that order. The sample is therefore a fair draw,
 * not the first N sentences of the document.
 */
export function sampleGroundTruthSentences(text: string, limit: number): string[] {
  if (!(limit > 0)) return [];
  const wanted = Math.floor(limit);

  const seen = new Set<string>();
  const candidates: { sentence: string; hash: number }[] = [];

  for (const raw of sentencesOf(text)) {
    const sentence = collapseWhitespace(raw);
    if (sentence.length < MIN_SENTENCE_CHARS || sentence.length > MAX_SENTENCE_CHARS) continue;
    if (wordsOf(sentence).length > MAX_SENTENCE_WORDS) continue;
    if (seen.has(sentence)) continue;
    seen.add(sentence);
    candidates.push({ sentence, hash: stableHash(sentence) });
  }

  candidates.sort((a, b) => {
    if (a.hash !== b.hash) return a.hash - b.hash;
    if (a.sentence === b.sentence) return 0;
    return a.sentence < b.sentence ? -1 : 1;
  });

  return candidates.slice(0, wanted).map((candidate) => candidate.sentence);
}

export interface AnchorResolveReport {
  readonly total: number;
  readonly exact: number;
  readonly fuzzy: number;
  /** Samples `resolveQuote` refused at the app's own 0.90 threshold. */
  readonly orphan: number;
  /** `(exact + fuzzy) / total`; 0 for an empty sample. */
  readonly rate: number;
  /**
   * Median `charStart` of a lower-threshold probe for the unresolved samples,
   * against the document's own length, so a cluster of failures can be located
   * without printing any text. Null when no unresolved sample has even a rough
   * location.
   */
  readonly orphanMedianOffset: number | null;
  /** The document length the offsets should be read against. */
  readonly docLength: number;
}

/** Deliberately loose: this only locates an unresolved sample, it never accepts one. */
const ORPHAN_PROBE_SIMILARITY = 0.5;

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = values.slice().sort((a, b) => a - b);
  return sorted[(sorted.length - 1) >> 1] ?? null;
}

/**
 * Resolve each sampled sentence against the recognised document with the app's
 * own `resolveQuote`. This is the metric that matters for a scan: text can be
 * legible to a human and still unusable if a quote in it cannot be located.
 */
export function anchorResolveReport(
  doc: DocIndex,
  sentences: readonly string[],
): AnchorResolveReport {
  let exact = 0;
  let fuzzy = 0;
  let orphan = 0;
  const orphanOffsets: number[] = [];

  for (const sentence of sentences) {
    const match = resolveQuote(doc, sentence);
    if (match === null) {
      orphan += 1;
      const probe = resolveQuote(doc, sentence, { minSimilarity: ORPHAN_PROBE_SIMILARITY });
      if (probe !== null) orphanOffsets.push(probe.charStart);
      continue;
    }
    if (match.method === 'exact') exact += 1;
    else fuzzy += 1;
  }

  const total = sentences.length;
  const resolved = exact + fuzzy;
  return {
    total,
    exact,
    fuzzy,
    orphan,
    rate: total === 0 ? 0 : resolved / total,
    orphanMedianOffset: median(orphanOffsets),
    docLength: doc.docText.length,
  };
}
