/**
 * Citation resolution for the local prompt profile.
 *
 * A local model is asked to return sentence *numbers* (`cites`) instead of
 * verbatim quote text. This module turns those numbers back into quotes the
 * existing brief validator accepts: it copies the cited sentence, merges it with
 * the next sentences when it is too short, and fits the result into the quote
 * bounds. Short sentences are merged (up to three), otherwise a quote that the
 * model could not ground is dropped rather than allowed to fail the whole brief.
 *
 * Pure, synchronous and total: the candidate is never mutated, and malformed
 * values are passed through so the validator can report them.
 */

import { wordCount } from '../text/sentences';
import {
  MAX_QUOTES_PER_CLAIM,
  QUOTE_MAX_CHARS,
  QUOTE_MAX_WORDS,
  QUOTE_MIN_CHARS,
  QUOTE_MIN_WORDS,
} from './schema';

/** The numbered sentences of one prompt section, in the order shown to the model. */
export interface LocalSentenceIndex {
  sectionId: string;
  /** The model sees these 1-based; position `n` is index `n - 1` here. */
  sentences: readonly string[];
}

/** A short sentence may absorb at most this many sentences (itself included). */
const MAX_MERGED_SENTENCES = 3;

const WHITESPACE = /\s+/;
const DIGITS = /^\d+$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asArray(value: unknown): readonly unknown[] | null {
  if (!Array.isArray(value)) return null;
  // `Array.isArray` narrows to `any[]`; re-annotating keeps the elements unknown.
  const items: readonly unknown[] = value;
  return items;
}

/**
 * The first `maxWords` tokens of `words`, counted with the validator's own
 * `wordCount` so a kept token never pushes the quote past the word bound.
 */
function firstWords(words: readonly string[], maxWords: number): string[] {
  const kept: string[] = [];
  let counted = 0;
  for (const word of words) {
    const next = counted + wordCount(word);
    if (kept.length > 0 && next > maxWords) break;
    kept.push(word);
    counted = next;
  }
  return kept;
}

/**
 * Fit one sentence into the quote bounds: at least 6 words and 6 characters, at
 * most 35 words and 300 characters. Words are joined with single spaces and
 * trailing words are dropped to meet the character bound while at least six
 * words remain. Returns null when no valid quote can be cut.
 */
export function fitSentenceQuote(text: string): string | null {
  const trimmed = text.trim();
  if (trimmed.length === 0 || wordCount(trimmed) < QUOTE_MIN_WORDS) return null;

  const words = firstWords(trimmed.split(WHITESPACE), QUOTE_MAX_WORDS);
  while (words.length > QUOTE_MIN_WORDS && words.join(' ').length > QUOTE_MAX_CHARS) {
    words.pop();
  }

  const quote = words.join(' ');
  if (quote.length < QUOTE_MIN_CHARS || quote.length > QUOTE_MAX_CHARS) return null;
  if (wordCount(quote) < QUOTE_MIN_WORDS || wordCount(quote) > QUOTE_MAX_WORDS) return null;
  return quote;
}

/**
 * The quote for one 0-based sentence position. A sentence below the minimum is
 * merged with the following sentences in the same section (at most three
 * sentences in total) before it is fitted.
 */
function quoteAt(sentences: readonly string[], position: number): string | null {
  const first = sentences[position];
  if (first === undefined) return null;

  const parts = [first];
  let next = position + 1;
  while (parts.length < MAX_MERGED_SENTENCES && wordCount(parts.join(' ')) < QUOTE_MIN_WORDS) {
    const following = sentences[next];
    if (following === undefined) break;
    parts.push(following);
    next += 1;
  }
  return fitSentenceQuote(parts.join(' '));
}

/** A 1-based sentence number, from a number or an all-digit string. */
function citePosition(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isInteger(value) && value >= 1 ? value : null;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return DIGITS.test(trimmed) ? Number.parseInt(trimmed, 10) : null;
  }
  return null;
}

/** The quote texts produced by a claim's `cites`, deduplicated and capped. */
function quotesFromCites(cites: unknown, sentences: readonly string[]): string[] {
  const entries = asArray(cites);
  if (entries === null) return [];

  const quotes: string[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    const position = citePosition(entry);
    if (position === null) continue;
    const quote = quoteAt(sentences, position - 1);
    if (quote === null || seen.has(quote)) continue;
    seen.add(quote);
    quotes.push(quote);
    if (quotes.length >= MAX_QUOTES_PER_CLAIM) break;
  }
  return quotes;
}

function withoutCites(claim: Record<string, unknown>): Record<string, unknown> {
  const copy: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(claim)) {
    if (key !== 'cites') copy[key] = value;
  }
  return copy;
}

function hasQuotes(claim: Record<string, unknown>): boolean {
  const quotes = asArray(claim['quotes']);
  return quotes !== null && quotes.length > 0;
}

type ClaimResult =
  | { readonly keep: false }
  | { readonly keep: true; readonly claim: unknown; readonly changed: boolean };

/**
 * Resolve one claim. A claim without `cites` is returned untouched; a claim
 * whose cites yield no quote is kept only if it already carries quotes, so one
 * unusable cite cannot drop a grounded claim or fail the whole brief.
 */
function resolveClaim(claim: unknown, sentences: readonly string[]): ClaimResult {
  if (!isRecord(claim)) return { keep: true, claim, changed: false };
  if (!Object.hasOwn(claim, 'cites')) {
    // No cites and no quotes is not a claim the brief schema can accept; drop
    // it here so one omitted field does not fail the whole answer.
    return hasQuotes(claim) ? { keep: true, claim, changed: false } : { keep: false };
  }

  const quotes = quotesFromCites(claim['cites'], sentences);
  if (quotes.length > 0) {
    return {
      keep: true,
      claim: { ...withoutCites(claim), quotes: quotes.map((text) => ({ text })) },
      changed: true,
    };
  }
  if (hasQuotes(claim)) {
    return { keep: true, claim: withoutCites(claim), changed: true };
  }
  return { keep: false };
}

/**
 * Resolve one section's claims against its sentences. A section whose id is not
 * in the index, or that has no claims array, is left untouched for the existing
 * section validator to reject.
 */
function resolveSection(
  section: unknown,
  sentencesById: ReadonlyMap<string, readonly string[]>,
): unknown {
  if (!isRecord(section)) return section;
  const claims = asArray(section['claims']);
  const sectionId = section['sectionId'];
  if (claims === null || typeof sectionId !== 'string') return section;
  const sentences = sentencesById.get(sectionId);
  if (sentences === undefined) return section;

  let changed = false;
  const kept: unknown[] = [];
  for (const claim of claims) {
    const result = resolveClaim(claim, sentences);
    if (!result.keep) {
      changed = true;
      continue;
    }
    if (result.changed) changed = true;
    kept.push(result.claim);
  }

  return changed ? { ...section, claims: kept } : section;
}

/**
 * Replace each claim's `cites` with the quoted sentences they number. Returns a
 * new candidate (or the original when nothing changed); the input is never
 * mutated. Non-object candidates are returned unchanged.
 */
export function resolveCitedQuotes(
  candidate: unknown,
  index: readonly LocalSentenceIndex[],
): unknown {
  if (!isRecord(candidate)) return candidate;
  const sections = asArray(candidate['sections']);
  if (sections === null) return candidate;

  const sentencesById = new Map<string, readonly string[]>();
  for (const entry of index) {
    if (!sentencesById.has(entry.sectionId)) sentencesById.set(entry.sectionId, entry.sentences);
  }

  const resolved = sections.map((section) => resolveSection(section, sentencesById));
  if (resolved.every((section, position) => section === sections[position])) return candidate;
  return { ...candidate, sections: resolved };
}
