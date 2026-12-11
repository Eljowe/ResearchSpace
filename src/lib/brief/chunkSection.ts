/**
 * Overlapping chunking and claim-merging for over-budget sections.
 *
 * Borrowed from LangExtract's overlapping chunk + merge pattern: a section
 * longer than one prompt is split into sequential chunks that share an
 * overlap region, each chunk is summarised on its own, and the per-chunk
 * answers are merged back into one section. Claims that merely repeat
 * because they came from the overlap are deduplicated during the merge, so
 * the reader sees each finding once.
 *
 * Pure, synchronous and allocation-light like the rest of `lib/brief`.
 */

import { normalize } from '../text/normalize';
import { truncateWords, wordCount } from '../text/sentences';
import { SUMMARY_MAX_WORDS, type BriefSection, type Claim } from './schema';

/** Default characters shared between consecutive chunks of one section. */
export const DEFAULT_CHUNK_OVERLAP = 800;

/** Most chunks one section may be split into before it counts as truncated. */
export const MAX_SECTION_CHUNKS = 8;

/** Shortest normalized quote that can match by substring in the merge. */
const DUPLICATE_MIN_CHARS = 20;

export interface SectionChunk {
  readonly index: number;
  readonly text: string;
  readonly charStart: number;
  readonly charEnd: number;
}

export interface ChunkSectionOptions {
  readonly maxChars: number;
  readonly overlapChars?: number;
  readonly maxChunks?: number;
}

export interface SectionChunkPlan {
  readonly chunks: readonly SectionChunk[];
  readonly charsCovered: number;
  readonly truncated: boolean;
}

function lastIndexInWindow(
  text: string,
  needle: string,
  windowStart: number,
  windowEnd: number,
): number {
  const from = windowEnd - needle.length;
  if (from < windowStart) return -1;
  const index = text.lastIndexOf(needle, from);
  return index >= windowStart ? index : -1;
}

/**
 * The end of the chunk starting at `start`: a clean boundary near
 * `start + maxChars`, searched backwards over the last ~20% of the window in
 * the order paragraph break, sentence end, line break, space. Falls back to
 * the exact end of the window when the window holds no boundary at all.
 */
function chooseCut(text: string, start: number, idealEnd: number, maxChars: number): number {
  const windowStart = start + Math.floor(maxChars * 0.8);

  const paragraph = lastIndexInWindow(text, '\n\n', windowStart, idealEnd);
  if (paragraph !== -1) return paragraph + 2;

  let sentence = -1;
  for (const needle of ['. ', '? ', '! ']) {
    const index = lastIndexInWindow(text, needle, windowStart, idealEnd);
    if (index > sentence) sentence = index;
  }
  if (sentence !== -1) return sentence + 1;

  const newline = lastIndexInWindow(text, '\n', windowStart, idealEnd);
  if (newline !== -1) return newline + 1;

  const space = lastIndexInWindow(text, ' ', windowStart, idealEnd);
  if (space !== -1) return space;

  return idealEnd;
}

function isWhitespace(char: string): boolean {
  return char === ' ' || char === '\n' || char === '\t' || char === '\r';
}

/**
 * Snap a chunk start forward to the next word boundary, when one lies before
 * `cut`. Returns `null` when no boundary is reachable without giving up the
 * overlap, so the caller keeps the unsnapped start.
 */
function snapForwardStart(text: string, nominalStart: number, cut: number): number | null {
  if (
    nominalStart > 0 &&
    !isWhitespace(text.charAt(nominalStart)) &&
    isWhitespace(text.charAt(nominalStart - 1))
  ) {
    return nominalStart;
  }

  for (let index = nominalStart; index < cut; index += 1) {
    if (!isWhitespace(text.charAt(index))) continue;
    let snapped = index + 1;
    while (snapped < cut && isWhitespace(text.charAt(snapped))) snapped += 1;
    return snapped < cut ? snapped : null;
  }
  return null;
}

/**
 * Split `text` into sequential chunks of at most `maxChars`, each sharing an
 * overlap with the previous one. Stops after `maxChunks` chunks; `truncated`
 * reports whether the plan failed to cover the whole text.
 */
export function splitSectionIntoChunks(
  text: string,
  options: ChunkSectionOptions,
): SectionChunkPlan {
  const { maxChars } = options;
  const overlapChars = Math.max(0, options.overlapChars ?? DEFAULT_CHUNK_OVERLAP);
  const maxChunks = options.maxChunks ?? MAX_SECTION_CHUNKS;

  if (text.length <= maxChars) {
    return {
      chunks: [{ index: 0, text, charStart: 0, charEnd: text.length }],
      charsCovered: text.length,
      truncated: false,
    };
  }
  if (maxChars <= 0 || maxChunks <= 0) {
    return { chunks: [], charsCovered: 0, truncated: text.length > 0 };
  }

  const chunks: SectionChunk[] = [];
  let start = 0;

  while (start < text.length && chunks.length < maxChunks) {
    if (text.length - start <= maxChars) {
      chunks.push({
        index: chunks.length,
        text: text.slice(start),
        charStart: start,
        charEnd: text.length,
      });
      break;
    }

    const idealEnd = start + maxChars;
    let cut = chooseCut(text, start, idealEnd, maxChars);
    if (cut <= start) cut = idealEnd;
    if (cut > idealEnd) cut = idealEnd;

    chunks.push({
      index: chunks.length,
      text: text.slice(start, cut),
      charStart: start,
      charEnd: cut,
    });
    if (chunks.length >= maxChunks) break;

    let nextStart = cut - overlapChars;
    if (nextStart <= start) {
      nextStart = start + 1;
    } else {
      const snapped = snapForwardStart(text, nextStart, cut);
      if (snapped !== null && snapped > start && snapped < cut) nextStart = snapped;
    }
    if (nextStart <= start) nextStart = start + 1;

    start = nextStart;
  }

  const last = chunks[chunks.length - 1];
  const charsCovered = last?.charEnd ?? 0;
  return { chunks, charsCovered, truncated: charsCovered < text.length };
}

function normalizedQuoteKey(text: string): string {
  return normalize(text).norm.toLowerCase();
}

function isDuplicateQuote(candidate: string, kept: string): boolean {
  if (candidate === kept) return true;
  if (candidate.length < DUPLICATE_MIN_CHARS || kept.length < DUPLICATE_MIN_CHARS) return false;
  return candidate.includes(kept) || kept.includes(candidate);
}

function mergeSummaries(chunks: readonly BriefSection[]): string {
  const seen = new Set<string>();
  const parts: string[] = [];

  for (const chunk of chunks) {
    const summary = chunk.summary.trim();
    if (summary.length === 0 || seen.has(summary)) continue;
    seen.add(summary);
    parts.push(summary);
  }

  const combined = parts.join(' ');
  if (wordCount(combined) <= SUMMARY_MAX_WORDS) return combined;

  let result = truncateWords(combined, SUMMARY_MAX_WORDS);
  let limit = SUMMARY_MAX_WORDS;
  while (wordCount(result) > SUMMARY_MAX_WORDS && limit > 0) {
    limit -= 1;
    result = truncateWords(combined, limit);
  }
  return result;
}

/**
 * Merge the per-chunk answers of one section into a single section.
 * Claims are kept in first-seen order; a later claim whose first quote is
 * identical to, or (at 20+ normalized characters) a substring/superstring
 * of, an already-kept claim's first quote is dropped as an overlap repeat.
 * Claim ids are re-scoped to `${sectionId}:c<n>` in kept order.
 */
export function mergeChunkSections(
  sectionId: string,
  chunks: readonly BriefSection[],
): BriefSection {
  const keptClaims: Claim[] = [];
  const keptQuoteKeys: string[] = [];

  for (const chunk of chunks) {
    for (const claim of chunk.claims) {
      const firstQuote = claim.quotes[0]?.text ?? '';
      const key = firstQuote.length > 0 ? normalizedQuoteKey(firstQuote) : '';
      if (key.length > 0 && keptQuoteKeys.some((kept) => isDuplicateQuote(key, kept))) {
        continue;
      }
      if (key.length > 0) keptQuoteKeys.push(key);
      keptClaims.push({ ...claim, id: `${sectionId}:c${keptClaims.length + 1}` });
    }
  }

  return { sectionId, summary: mergeSummaries(chunks), claims: keptClaims };
}
