/**
 * Salvage of a model brief that fails validation on individual items, before
 * the whole (paid) answer is thrown away.
 *
 * The pipeline calls this only after `validateBriefCandidate` rejected the
 * parsed output. It never relaxes a rule: every kept quote is still a verbatim
 * substring inside the 6-60 word / 6-500 character bounds, and every claim
 * still carries at least one quote. What changes is scope:
 *
 * - a too-short quote that occurs verbatim in the grounding text is widened to
 *   its enclosing sentence(s); one that cannot be widened is dropped,
 * - a too-long quote is trimmed to a verbatim in-bounds span, or dropped,
 * - a claim left with no quote is dropped; quotes beyond the maximum are
 *   trimmed; a section with no claims is kept (the schema allows that),
 * - an unknown or duplicate section id drops that section,
 * - a duplicate claim id or an invalid kind drops that claim; a `result`
 *   whose quotes report no outcome is re-tagged `claim` and kept (its
 *   `metric`/`value`/`comparison` are dropped), with a warning,
 * - an unquoted `metric`/`value` drops those fields, not the claim,
 * - an ungrounded tag, an invalid term, question or overview is dropped,
 * - over-count arrays are trimmed and over-long prose is trimmed to its word
 *   limit.
 *
 * Everything adjusted or dropped is counted in a `SalvageReport`; counts only,
 * never paper text. `isLittleLoss` is the policy the pipeline uses to decide
 * whether that report is small enough to skip the paid retry.
 *
 * Pure, synchronous and total: the input is never mutated, and malformed values
 * are reported rather than thrown.
 */

import { fitSentenceQuote } from './citations';
import {
  MAX_BRIEF_WARNINGS,
  MAX_OPEN_QUESTIONS,
  MAX_QUOTES_PER_CLAIM,
  MAX_TAGS,
  MAX_TERMS,
  OVERVIEW_MAX_WORDS,
  SUMMARY_MAX_WORDS,
  TLDR_MAX_WORDS,
  claimKindSchema,
  overviewSchema,
  tagSchema,
  type Brief,
  type BriefOverview,
  type BriefSection,
  type BriefTerm,
  type Claim,
  type ClaimQuote,
} from './schema';
import {
  QUOTE_MAX_CHARS,
  QUOTE_MAX_WORDS,
  QUOTE_MIN_CHARS,
  QUOTE_MIN_WORDS,
} from '../text/quoteBounds';
import { normalize, origRangeFor } from '../text/normalize';
import type { SectionRole } from '../text/sections';
import { wordCount } from '../text/sentences';
import { validateLongSection } from './longSection';
import {
  parseJsonCandidate,
  sectionSemanticIssues,
  tagIsGrounded,
  validateBriefCandidate,
  type BriefValidationError,
  type Result,
} from './validate';

export interface SalvageOptions {
  /** Section ids rendered into the prompt; any other id is unknown. */
  sectionIds: readonly string[];
  /**
   * Title + abstract + section text, already concatenated. Without it no quote
   * can be widened, and a too-short quote is dropped instead.
   */
  groundingText?: string | undefined;
  /**
   * Detected role per section id. Passed to the semantic check so a `result`
   * in an `introduction` or `method` section needs an explicit outcome phrase.
   */
  sectionRoles?: ReadonlyMap<string, SectionRole> | undefined;
}

/** What one section lost or had adjusted; its id prefixes the warning line. */
export interface SectionRepair {
  sectionId: string;
  droppedClaims: number;
  /** `result` claims kept by re-tagging them `claim` instead of dropping them. */
  retaggedClaims: number;
  widenedQuotes: number;
  trimmedQuotes: number;
  droppedQuotes: number;
  cappedProse: number;
}

export interface SalvageReport {
  /** Claims in the model's answer, the denominator for the loss share. */
  inputClaims: number;
  /** Claims in the salvaged brief. */
  keptClaims: number;
  /** `result` claims kept by re-tagging them `claim` (their fields were dropped). */
  retaggedClaims: number;
  droppedSections: number;
  droppedClaims: number;
  widenedQuotes: number;
  trimmedQuotes: number;
  droppedQuotes: number;
  /** Tags, terms, open questions, metric fields and overviews dropped. */
  droppedItems: number;
  /** Summaries, `tldr` and overview fields trimmed to their word limit. */
  cappedProse: number;
  /** True when the candidate differs from the model's answer. */
  changed: boolean;
  /**
   * Reader-facing note lines for the brief body's `warnings`. Counts and
   * section ids only; never paper text.
   */
  warnings: string[];
  /** Per-section counts, so a regeneration can replace one section's note. */
  sections: SectionRepair[];
}

export interface SalvagedBrief {
  brief: Brief;
  report: SalvageReport;
}

export interface SalvagedSection {
  section: BriefSection;
  report: SalvageReport;
}

interface SalvageState {
  options: SalvageOptions;
  knownSections: ReadonlySet<string>;
  seenSections: Set<string>;
  seenClaims: Set<string>;
  inputClaims: number;
  retaggedClaims: number;
  droppedSections: number;
  droppedClaims: number;
  widenedQuotes: number;
  trimmedQuotes: number;
  droppedQuotes: number;
  droppedItems: number;
  cappedProse: number;
  repairs: Map<string, SectionRepair>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asArray(value: unknown): readonly unknown[] | null {
  if (!Array.isArray(value)) return null;
  const items: readonly unknown[] = value;
  return items;
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function isSpace(ch: string): boolean {
  return /\s/.test(ch);
}

/** Keep the first `maxWords` words, counted with the validator's own `wordCount`. */
function capWords(text: string, maxWords: number): string {
  const trimmed = text.trim();
  if (trimmed.length === 0 || wordCount(trimmed) <= maxWords) return trimmed;

  const kept: string[] = [];
  let counted = 0;
  for (const word of trimmed.split(/\s+/)) {
    const next = counted + wordCount(word);
    if (kept.length > 0 && next > maxWords) break;
    kept.push(word);
    counted = next;
  }
  return kept.join(' ');
}

/* ------------------------------------------------------------ quote bounds */

function quoteInBounds(text: string): boolean {
  const words = wordCount(text);
  return (
    words >= QUOTE_MIN_WORDS &&
    words <= QUOTE_MAX_WORDS &&
    text.length >= QUOTE_MIN_CHARS &&
    text.length <= QUOTE_MAX_CHARS
  );
}

interface Span {
  start: number;
  end: number;
  text: string;
}

/** A span with surrounding whitespace trimmed and the offsets moved with it. */
function spanAt(text: string, start: number, end: number): Span {
  const slice = text.slice(start, end);
  const leading = slice.length - slice.trimStart().length;
  const trailing = slice.length - slice.trimEnd().length;
  const trimmedStart = start + leading;
  const trimmedEnd = end - trailing;
  return { start: trimmedStart, end: trimmedEnd, text: text.slice(trimmedStart, trimmedEnd) };
}

/**
 * The first occurrence of `quote` in `grounding`, tolerating the same
 * typography differences the anchor resolver folds away: any run of
 * whitespace, curly quotes, dashes, ligatures and hyphens broken across a line.
 * Matching happens on the normalised text and the range is projected back, so
 * the returned offsets index the raw string. Returns null when the text does
 * not occur.
 */
function locateQuote(grounding: string, quote: string): { start: number; end: number } | null {
  const trimmed = quote.trim();
  if (trimmed.length === 0) return null;

  const exact = grounding.indexOf(trimmed);
  if (exact !== -1) return { start: exact, end: exact + trimmed.length };

  const needle = normalize(trimmed).norm;
  if (needle.length === 0) return null;
  const text = normalize(grounding);
  const at = text.norm.indexOf(needle);
  if (at === -1) return null;
  return origRangeFor({ start: at, end: at + needle.length }, text.segments);
}

/** Start of the sentence that contains `index`, after any preceding whitespace. */
function sentenceStartAt(text: string, index: number): number {
  let i = index;
  while (i > 0) {
    const ch = text.charAt(i - 1);
    if (ch === '.' || ch === '!' || ch === '?') {
      if (isSpace(text.charAt(i))) break;
    }
    i -= 1;
  }
  while (i < index && isSpace(text.charAt(i))) i += 1;
  return i;
}

/** End of the sentence that contains `index`, terminal punctuation included. */
function sentenceEndAt(text: string, index: number): number {
  let i = index;
  while (i < text.length) {
    const ch = text.charAt(i);
    if (ch === '.' || ch === '!' || ch === '?') {
      const next = i + 1;
      if (next >= text.length || isSpace(text.charAt(next))) {
        i = next;
        break;
      }
    }
    i += 1;
  }
  return i;
}

function nextSentenceEnd(text: string, end: number): number | null {
  let i = end;
  while (i < text.length && isSpace(text.charAt(i))) i += 1;
  if (i >= text.length) return null;
  return sentenceEndAt(text, i);
}

function previousSentenceStart(text: string, start: number): number | null {
  if (start <= 0) return null;
  let i = start;
  while (i > 0 && isSpace(text.charAt(i - 1))) i -= 1;
  while (i > 0) {
    const ch = text.charAt(i - 1);
    if (ch === '.' || ch === '!' || ch === '?') {
      if (isSpace(text.charAt(i))) {
        while (i < start && isSpace(text.charAt(i))) i += 1;
        return i;
      }
    }
    i -= 1;
  }
  return 0;
}

/** Start of the word containing or preceding `index`. */
function previousWordStart(text: string, index: number): number | null {
  let i = index;
  while (i > 0 && isSpace(text.charAt(i - 1))) i -= 1;
  if (i === 0) return null;
  while (i > 0 && !isSpace(text.charAt(i - 1))) i -= 1;
  return i;
}

/** End of the word after `index`. */
function nextWordEnd(text: string, index: number): number | null {
  let i = index;
  while (i < text.length && isSpace(text.charAt(i))) i += 1;
  if (i >= text.length) return null;
  while (i < text.length && !isSpace(text.charAt(i))) i += 1;
  return i;
}

function spanInBounds(text: string, span: Span, quote: { start: number; end: number }): boolean {
  return (
    span.start <= quote.start &&
    span.end >= quote.end &&
    quoteInBounds(text.slice(span.start, span.end))
  );
}

/**
 * Shrink an over-long enclosing span to the largest in-bounds prefix that still
 * contains the quote; when the quote sits too late for that, trim the head
 * instead. Returns null when no in-bounds span keeps the quote whole.
 */
function shrinkSpan(
  grounding: string,
  span: Span,
  quote: { start: number; end: number },
): string | null {
  let left = span.start;
  let right = span.end;

  let guard = 0;
  while (!quoteInBounds(grounding.slice(left, right)) && right > quote.end && guard < 200) {
    guard += 1;
    const previous = previousWordStart(grounding, right);
    if (previous === null || previous <= quote.end) break;
    right = previous;
  }
  let current = spanAt(grounding, left, right);
  if (spanInBounds(grounding, current, quote)) return current.text;

  left = span.start;
  right = span.end;
  guard = 0;
  while (!quoteInBounds(grounding.slice(left, right)) && left < quote.start && guard < 200) {
    guard += 1;
    const following = nextWordEnd(grounding, left);
    if (following === null || following >= quote.start) break;
    left = following;
  }
  current = spanAt(grounding, left, right);
  if (spanInBounds(grounding, current, quote)) return current.text;
  return null;
}

/** Grow word by word around the occurrence until the minimum word count. */
function growAround(grounding: string, quote: { start: number; end: number }): string | null {
  let left = quote.start;
  let right = quote.end;
  while (left > 0 && !isSpace(grounding.charAt(left - 1))) left -= 1;
  while (right < grounding.length && !isSpace(grounding.charAt(right))) right += 1;

  let guard = 0;
  while (wordCount(grounding.slice(left, right)) < QUOTE_MIN_WORDS && guard < 200) {
    guard += 1;
    const previous = previousWordStart(grounding, left);
    const following = nextWordEnd(grounding, right);
    if (previous !== null && wordCount(grounding.slice(previous, right)) <= QUOTE_MAX_WORDS) {
      left = previous;
    } else if (following !== null) {
      right = following;
    } else {
      break;
    }
  }

  const span = spanAt(grounding, left, right);
  return quoteInBounds(span.text) ? span.text : null;
}

/**
 * Widen a too-short quote to its enclosing sentence(s), growing forward and
 * then backward until the 6-word floor is met. When that sentence is longer
 * than the 60-word / 500-character ceiling, the span is trimmed while keeping
 * the original quote whole; when even that is impossible, words are added
 * around the occurrence instead. Every result is a verbatim slice of the
 * grounding text and null means "drop the quote".
 */
function widenShortQuote(quote: string, grounding: string): string | null {
  const located = locateQuote(grounding, quote);
  if (located === null) return null;

  let left = sentenceStartAt(grounding, located.start);
  let right = sentenceEndAt(grounding, located.end);
  if (left > located.start) left = located.start;
  if (right < located.end) right = located.end;

  let guard = 0;
  while (wordCount(grounding.slice(left, right)) < QUOTE_MIN_WORDS && guard < 8) {
    guard += 1;
    const next = nextSentenceEnd(grounding, right);
    if (next === null) break;
    right = next;
  }
  guard = 0;
  while (wordCount(grounding.slice(left, right)) < QUOTE_MIN_WORDS && guard < 8) {
    guard += 1;
    const previous = previousSentenceStart(grounding, left);
    if (previous === null) break;
    left = previous;
  }

  const enclosing = spanAt(grounding, left, right);
  if (spanInBounds(grounding, enclosing, located)) return enclosing.text;

  const shrunk = shrinkSpan(grounding, enclosing, located);
  if (shrunk !== null) return shrunk;
  return growAround(grounding, located);
}

/* ---------------------------------------------------------------- counters */

function repairFor(state: SalvageState, sectionId: string): SectionRepair {
  const existing = state.repairs.get(sectionId);
  if (existing !== undefined) return existing;
  const created: SectionRepair = {
    sectionId,
    droppedClaims: 0,
    retaggedClaims: 0,
    widenedQuotes: 0,
    trimmedQuotes: 0,
    droppedQuotes: 0,
    cappedProse: 0,
  };
  state.repairs.set(sectionId, created);
  return created;
}

function dropClaim(state: SalvageState, sectionId: string): void {
  state.droppedClaims += 1;
  repairFor(state, sectionId).droppedClaims += 1;
}

function retagClaim(state: SalvageState, sectionId: string): void {
  state.retaggedClaims += 1;
  repairFor(state, sectionId).retaggedClaims += 1;
}

function dropQuote(state: SalvageState, sectionId: string): void {
  state.droppedQuotes += 1;
  repairFor(state, sectionId).droppedQuotes += 1;
}

function capProse(text: string, maxWords: number, state: SalvageState, sectionId?: string): string {
  const capped = capWords(text, maxWords);
  if (capped !== text) {
    state.cappedProse += 1;
    if (sectionId !== undefined) repairFor(state, sectionId).cappedProse += 1;
  }
  return capped;
}

/* ------------------------------------------------------------------- claims */

/**
 * One quote text after repair, or null when it had to be dropped. A kept quote
 * is always inside the validator's bounds; a widened quote is a verbatim slice
 * of the grounding text, and a trimmed quote is its own first words.
 */
function sanitizeQuoteText(raw: unknown, state: SalvageState, sectionId: string): string | null {
  if (typeof raw !== 'string') {
    dropQuote(state, sectionId);
    return null;
  }

  const text = raw.trim();
  if (text.length === 0) {
    dropQuote(state, sectionId);
    return null;
  }
  if (quoteInBounds(text)) return text;

  const words = wordCount(text);
  if (words < QUOTE_MIN_WORDS || text.length < QUOTE_MIN_CHARS) {
    const grounding = state.options.groundingText;
    const widened = grounding === undefined ? null : widenShortQuote(text, grounding);
    if (widened !== null) {
      state.widenedQuotes += 1;
      repairFor(state, sectionId).widenedQuotes += 1;
      return widened;
    }
    dropQuote(state, sectionId);
    return null;
  }

  const trimmed = fitSentenceQuote(text);
  if (trimmed === null) {
    dropQuote(state, sectionId);
    return null;
  }
  state.trimmedQuotes += 1;
  repairFor(state, sectionId).trimmedQuotes += 1;
  return trimmed;
}

function sanitizeQuote(raw: unknown, state: SalvageState, sectionId: string): ClaimQuote | null {
  if (!isRecord(raw)) {
    dropQuote(state, sectionId);
    return null;
  }
  const text = sanitizeQuoteText(raw['text'], state, sectionId);
  if (text === null) return null;

  const page = raw['page'];
  return typeof page === 'number' && Number.isInteger(page) && page > 0 ? { text, page } : { text };
}

/** Optional `metric`, `value`, `comparison`: kept only as a bounded string. */
function optionalBounded(raw: unknown, maxChars: number, state: SalvageState): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.length > 0 && trimmed.length <= maxChars) return trimmed;
  }
  state.droppedItems += 1;
  return undefined;
}

/**
 * One claim after repair, or null when it has to be dropped. An unknown kind
 * drops the claim; a `result` with no outcome is re-tagged `claim` (dropping
 * its `metric`/`value`/`comparison`), and an unquoted number drops only the
 * `metric` and `value`, so the claim and its evidence survive.
 */
function sanitizeClaim(raw: unknown, state: SalvageState, sectionId: string): Claim | null {
  if (!isRecord(raw)) {
    dropClaim(state, sectionId);
    return null;
  }

  const id = nonEmptyString(raw['id']);
  if (id === null || state.seenClaims.has(id)) {
    dropClaim(state, sectionId);
    return null;
  }
  const text = nonEmptyString(raw['text']);
  if (text === null) {
    dropClaim(state, sectionId);
    return null;
  }
  const kind = claimKindSchema.safeParse(raw['kind']);
  if (!kind.success) {
    dropClaim(state, sectionId);
    return null;
  }

  const rawQuotes = asArray(raw['quotes']);
  const quotes: ClaimQuote[] = [];
  if (rawQuotes !== null) {
    for (const entry of rawQuotes) {
      if (quotes.length >= MAX_QUOTES_PER_CLAIM) {
        dropQuote(state, sectionId);
        continue;
      }
      const quote = sanitizeQuote(entry, state, sectionId);
      if (quote === null) continue;
      if (quotes.some((existing) => existing.text === quote.text)) {
        dropQuote(state, sectionId);
        continue;
      }
      quotes.push(quote);
    }
  }
  if (quotes.length === 0) {
    dropClaim(state, sectionId);
    return null;
  }

  let claim: Claim = {
    id,
    text,
    kind: kind.data,
    quotes,
  };
  const metric = optionalBounded(raw['metric'], 60, state);
  const value = optionalBounded(raw['value'], 40, state);
  const comparison = optionalBounded(raw['comparison'], 60, state);
  if (metric !== undefined) claim = { ...claim, metric };
  if (value !== undefined) claim = { ...claim, value };
  if (comparison !== undefined) claim = { ...claim, comparison };

  if (state.options.groundingText !== undefined) {
    const probe = (candidate: Claim): BriefSection => ({
      sectionId,
      summary: '',
      claims: [candidate],
    });
    const role = state.options.sectionRoles?.get(sectionId);
    let issues = sectionSemanticIssues(probe(claim), state.options.groundingText, role);
    if (issues.some((issue) => issue.code === 'E_BRIEF_KIND')) {
      // A result whose quotes report no outcome is kept as a claim instead of
      // being dropped: the evidence survived, only the label was wrong. The
      // result-only fields go with the retag, because they make no sense on a
      // claim. Retagging is not a loss, so `isLittleLoss` still skips the paid
      // retry for this repair alone.
      retagClaim(state, sectionId);
      claim = { id: claim.id, text: claim.text, kind: 'claim', quotes: claim.quotes };
      issues = sectionSemanticIssues(probe(claim), state.options.groundingText, role);
    }
    if (issues.some((issue) => issue.code === 'E_BRIEF_NUMBER')) {
      // The offending item is the unquoted field, not the claim.
      if (claim.metric !== undefined) state.droppedItems += 1;
      if (claim.value !== undefined) state.droppedItems += 1;
      claim = { ...claim };
      delete claim.metric;
      delete claim.value;
      issues = sectionSemanticIssues(probe(claim), state.options.groundingText, role);
    }
    if (issues.length > 0) {
      dropClaim(state, sectionId);
      return null;
    }
  }

  return claim;
}

/* ----------------------------------------------------------------- sections */

function sanitizeSection(raw: unknown, state: SalvageState): BriefSection | null {
  if (!isRecord(raw)) {
    state.droppedSections += 1;
    return null;
  }

  const sectionId = nonEmptyString(raw['sectionId']);
  if (
    sectionId === null ||
    !state.knownSections.has(sectionId) ||
    state.seenSections.has(sectionId)
  ) {
    state.droppedSections += 1;
    return null;
  }
  state.seenSections.add(sectionId);

  const summaryRaw = typeof raw['summary'] === 'string' ? raw['summary'].trim() : '';
  if (raw['summary'] !== undefined && typeof raw['summary'] !== 'string') state.droppedItems += 1;
  const summary = capProse(summaryRaw, SUMMARY_MAX_WORDS, state, sectionId);

  const claims: Claim[] = [];
  const rawClaims = asArray(raw['claims']);
  if (rawClaims === null) {
    if (raw['claims'] !== undefined && raw['claims'] !== null) state.droppedItems += 1;
  } else {
    for (const rawClaim of rawClaims) {
      state.inputClaims += 1;
      const claim = sanitizeClaim(rawClaim, state, sectionId);
      if (claim === null) continue;
      state.seenClaims.add(claim.id);
      claims.push(claim);
    }
  }

  return { sectionId, summary, claims };
}

/* ------------------------------------------------------------- other fields */

function sanitizeOverview(raw: unknown, state: SalvageState): BriefOverview | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isRecord(raw)) {
    state.droppedItems += 1;
    return undefined;
  }

  const contribution =
    typeof raw['contribution'] === 'string'
      ? capProse(raw['contribution'].trim(), OVERVIEW_MAX_WORDS, state)
      : '';
  const researchQuestion =
    typeof raw['researchQuestion'] === 'string'
      ? capProse(raw['researchQuestion'].trim(), OVERVIEW_MAX_WORDS, state)
      : raw['researchQuestion'] === null
        ? null
        : undefined;
  const dataAndSetting =
    typeof raw['dataAndSetting'] === 'string'
      ? capProse(raw['dataAndSetting'].trim(), OVERVIEW_MAX_WORDS, state)
      : raw['dataAndSetting'] === null
        ? null
        : undefined;

  const candidate: Record<string, unknown> = { contribution };
  if (researchQuestion !== undefined) candidate['researchQuestion'] = researchQuestion;
  if (dataAndSetting !== undefined) candidate['dataAndSetting'] = dataAndSetting;
  if (raw['studyType'] !== undefined) candidate['studyType'] = raw['studyType'];

  const parsed = overviewSchema.safeParse(candidate);
  if (!parsed.success) {
    state.droppedItems += 1;
    return undefined;
  }
  return parsed.data;
}

function sanitizeTags(raw: unknown, state: SalvageState): string[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  const entries = asArray(raw);
  if (entries === null) {
    state.droppedItems += 1;
    return undefined;
  }

  const tags: string[] = [];
  for (const entry of entries) {
    if (tags.length >= MAX_TAGS) {
      state.droppedItems += 1;
      continue;
    }
    const parsed = tagSchema.safeParse(entry);
    if (!parsed.success) {
      state.droppedItems += 1;
      continue;
    }
    const tag = parsed.data;
    if (
      state.options.groundingText !== undefined &&
      !tagIsGrounded(tag, state.options.groundingText)
    ) {
      state.droppedItems += 1;
      continue;
    }
    if (tags.includes(tag)) {
      state.droppedItems += 1;
      continue;
    }
    tags.push(tag);
  }
  return tags.length === 0 ? undefined : tags;
}

function sanitizeTerms(raw: unknown, state: SalvageState): BriefTerm[] {
  const entries = asArray(raw);
  if (entries === null) return [];

  const terms: BriefTerm[] = [];
  for (const entry of entries) {
    if (terms.length >= MAX_TERMS) {
      state.droppedItems += 1;
      continue;
    }
    if (!isRecord(entry)) {
      state.droppedItems += 1;
      continue;
    }
    const term = nonEmptyString(entry['term']);
    if (term === null) {
      state.droppedItems += 1;
      continue;
    }
    const definition =
      typeof entry['definition'] === 'string' ? entry['definition'].trim() : undefined;
    terms.push(
      definition === undefined || definition.length === 0 ? { term } : { term, definition },
    );
  }
  return terms;
}

function sanitizeQuestions(raw: unknown, state: SalvageState): string[] {
  const entries = asArray(raw);
  if (entries === null) return [];

  const questions: string[] = [];
  for (const entry of entries) {
    if (questions.length >= MAX_OPEN_QUESTIONS) {
      state.droppedItems += 1;
      continue;
    }
    const question = nonEmptyString(entry);
    if (question === null) {
      state.droppedItems += 1;
      continue;
    }
    questions.push(question);
  }
  return questions;
}

/* ---------------------------------------------------------------- warnings */

function hasRepair(repair: SectionRepair): boolean {
  return (
    repair.droppedClaims > 0 ||
    repair.retaggedClaims > 0 ||
    repair.widenedQuotes > 0 ||
    repair.trimmedQuotes > 0 ||
    repair.droppedQuotes > 0 ||
    repair.cappedProse > 0
  );
}

function dropVerb(count: number): string {
  return count === 1 ? 'was' : 'were';
}

function describeRepair(repair: SectionRepair): string {
  const parts: string[] = [];
  if (repair.droppedClaims > 0) {
    parts.push(`${repair.droppedClaims} claim${repair.droppedClaims === 1 ? '' : 's'} dropped`);
  }
  if (repair.retaggedClaims > 0) {
    parts.push(
      `${repair.retaggedClaims} result claim${repair.retaggedClaims === 1 ? '' : 's'} ` +
        `re-tagged as claim${repair.retaggedClaims === 1 ? '' : 's'}`,
    );
  }
  if (repair.widenedQuotes > 0) {
    parts.push(
      `${repair.widenedQuotes} short quote${repair.widenedQuotes === 1 ? '' : 's'} widened`,
    );
  }
  if (repair.trimmedQuotes > 0) {
    parts.push(
      `${repair.trimmedQuotes} over-long quote${repair.trimmedQuotes === 1 ? '' : 's'} trimmed`,
    );
  }
  if (repair.droppedQuotes > 0) {
    parts.push(`${repair.droppedQuotes} quote${repair.droppedQuotes === 1 ? '' : 's'} dropped`);
  }
  if (repair.cappedProse > 0) {
    parts.push(`${repair.cappedProse} summary line${repair.cappedProse === 1 ? '' : 's'} trimmed`);
  }
  return `Section ${repair.sectionId}: ${parts.join('; ')}.`;
}

const MAX_SECTION_WARNING_LINES = 6;

function dedupeLines(lines: readonly string[]): string[] {
  const seen = new Set<string>();
  const kept: string[] = [];
  for (const line of lines) {
    if (line.length === 0 || seen.has(line)) continue;
    seen.add(line);
    kept.push(line);
  }
  return kept;
}

function warningsFor(state: SalvageState): string[] {
  const lines: string[] = [];
  if (state.droppedSections > 0) {
    lines.push(
      `${state.droppedSections} section${state.droppedSections === 1 ? '' : 's'} with an ` +
        `unknown or duplicate id ${dropVerb(state.droppedSections)} dropped.`,
    );
  }

  const repairs = [...state.repairs.values()].filter(hasRepair);
  for (const repair of repairs.slice(0, MAX_SECTION_WARNING_LINES)) {
    lines.push(describeRepair(repair));
  }
  if (repairs.length > MAX_SECTION_WARNING_LINES) {
    lines.push(
      `Section repairs continued in ${repairs.length - MAX_SECTION_WARNING_LINES} more sections.`,
    );
  }

  if (state.droppedItems > 0) {
    lines.push(
      `${state.droppedItems} invalid tag, term, question or metric item` +
        `${state.droppedItems === 1 ? '' : 's'} ${dropVerb(state.droppedItems)} dropped.`,
    );
  }
  if (state.cappedProse > 0) {
    lines.push(
      `${state.cappedProse} over-long summary or overview line` +
        `${state.cappedProse === 1 ? '' : 's'} ${dropVerb(state.cappedProse)} trimmed to the word limit.`,
    );
  }
  return dedupeLines(lines).slice(0, MAX_BRIEF_WARNINGS);
}

/* ------------------------------------------------------------------ report */

function countClaims(brief: Brief): number {
  return brief.sections.reduce((total, section) => total + section.claims.length, 0);
}

function unchangedReport(brief: Brief): SalvageReport {
  const claims = countClaims(brief);
  return {
    inputClaims: claims,
    keptClaims: claims,
    retaggedClaims: 0,
    droppedSections: 0,
    droppedClaims: 0,
    widenedQuotes: 0,
    trimmedQuotes: 0,
    droppedQuotes: 0,
    droppedItems: 0,
    cappedProse: 0,
    changed: false,
    warnings: [...(brief.warnings ?? [])],
    sections: [],
  };
}

function reportFor(
  state: SalvageState,
  keptBrief: Brief,
  previousWarnings: readonly string[],
): SalvageReport {
  const warnings = dedupeLines([...previousWarnings, ...warningsFor(state)]).slice(
    0,
    MAX_BRIEF_WARNINGS,
  );
  const changed =
    state.droppedSections > 0 ||
    state.droppedClaims > 0 ||
    state.retaggedClaims > 0 ||
    state.widenedQuotes > 0 ||
    state.trimmedQuotes > 0 ||
    state.droppedQuotes > 0 ||
    state.droppedItems > 0 ||
    state.cappedProse > 0;

  return {
    inputClaims: state.inputClaims,
    keptClaims: countClaims(keptBrief),
    retaggedClaims: state.retaggedClaims,
    droppedSections: state.droppedSections,
    droppedClaims: state.droppedClaims,
    widenedQuotes: state.widenedQuotes,
    trimmedQuotes: state.trimmedQuotes,
    droppedQuotes: state.droppedQuotes,
    droppedItems: state.droppedItems,
    cappedProse: state.cappedProse,
    changed,
    warnings,
    sections: [...state.repairs.values()].filter(hasRepair),
  };
}

/**
 * Whether a salvage report is small enough to accept without the paid retry:
 * no section was lost, and at most a tenth of the claims (at least one) were
 * dropped. Quote widening, quote trimming and prose capping never force a
 * retry, because the evidence and the claim survived.
 */
export function isLittleLoss(report: SalvageReport): boolean {
  if (report.droppedSections > 0) return false;
  if (report.inputClaims === 0) return false;
  const allowance = Math.max(1, Math.floor(report.inputClaims * 0.1));
  return report.droppedClaims <= allowance;
}

/* ------------------------------------------------------------------- entry */

function createState(options: SalvageOptions): SalvageState {
  return {
    options,
    knownSections: new Set(options.sectionIds),
    seenSections: new Set(),
    seenClaims: new Set(),
    inputClaims: 0,
    retaggedClaims: 0,
    droppedSections: 0,
    droppedClaims: 0,
    widenedQuotes: 0,
    trimmedQuotes: 0,
    droppedQuotes: 0,
    droppedItems: 0,
    cappedProse: 0,
    repairs: new Map(),
  };
}

/** App-written warnings already on an assembled brief, kept as strings. */
function previousWarnings(value: unknown): string[] {
  const entries = asArray(value);
  if (entries === null) return [];
  return dedupeLines(
    entries.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0),
  ).slice(0, MAX_BRIEF_WARNINGS);
}

function appFields(value: Record<string, unknown>): Record<string, unknown> {
  const fields: Record<string, unknown> = {};
  for (const key of ['truncation', 'paperFingerprint', 'skipped'] as const) {
    if (value[key] !== undefined) fields[key] = value[key];
  }
  return fields;
}

/**
 * Salvage a whole-brief candidate. `raw` may be the model's raw string (parsed
 * as JSON here) or an already parsed value. A candidate the strict validator
 * accepts is returned unchanged with an empty report; one that cannot be made
 * valid returns the strict validator's issues so the retry can name them.
 */
export function salvageBriefCandidate(
  raw: unknown,
  options: SalvageOptions,
): Result<SalvagedBrief, BriefValidationError[]> {
  const parsed =
    typeof raw === 'string' ? parseJsonCandidate(raw) : { ok: true as const, value: raw };
  if (!parsed.ok) return parsed;

  const strict = validateBriefCandidate(parsed.value, options);
  if (strict.ok)
    return { ok: true, value: { brief: strict.value, report: unchangedReport(strict.value) } };
  if (!isRecord(parsed.value)) return { ok: false, error: strict.error };

  const tldrRaw = nonEmptyString(parsed.value['tldr']);
  const rawSections = asArray(parsed.value['sections']);
  if (tldrRaw === null || rawSections === null) return { ok: false, error: strict.error };

  const state = createState(options);
  const tldr = capProse(tldrRaw, TLDR_MAX_WORDS, state);

  const sections: BriefSection[] = [];
  for (const rawSection of rawSections) {
    const section = sanitizeSection(rawSection, state);
    if (section !== null) sections.push(section);
  }
  if (sections.length === 0) return { ok: false, error: strict.error };

  const overview = sanitizeOverview(parsed.value['overview'], state);
  const tags = sanitizeTags(parsed.value['tags'], state);
  const terms = sanitizeTerms(parsed.value['terms'], state);
  const openQuestions = sanitizeQuestions(parsed.value['openQuestions'], state);

  const candidate: Record<string, unknown> = {
    tldr,
    sections,
    terms,
    openQuestions,
    ...(overview === undefined ? {} : { overview }),
    ...(tags === undefined ? {} : { tags }),
    ...appFields(parsed.value),
  };

  const checked = validateBriefCandidate(candidate, options);
  if (!checked.ok) return { ok: false, error: checked.error };

  const report = reportFor(state, checked.value, previousWarnings(parsed.value['warnings']));
  const brief =
    report.warnings.length === 0 ? checked.value : { ...checked.value, warnings: report.warnings };
  return { ok: true, value: { brief, report } };
}

/**
 * Salvage one per-section (`brief-long@1`) answer. The answer carries no ids,
 * so the section id is supplied and claim ids are scoped to it exactly as
 * `validateLongSection` does. Returns the strict validator's issues when the
 * answer cannot be made valid.
 */
export function salvageSectionCandidate(
  raw: unknown,
  options: {
    sectionId: string;
    groundingText?: string | undefined;
    sectionRole?: SectionRole | undefined;
  },
): Result<SalvagedSection, BriefValidationError[]> {
  const parsed =
    typeof raw === 'string' ? parseJsonCandidate(raw) : { ok: true as const, value: raw };
  if (!parsed.ok) return parsed;

  const strict = validateLongSection(parsed.value, options);
  if (strict.ok) {
    return {
      ok: true,
      value: {
        section: strict.value,
        report: {
          ...unchangedReport({
            tldr: 'One section.',
            sections: [strict.value],
            terms: [],
            openQuestions: [],
            truncation: [],
          }),
          sections: [],
        },
      },
    };
  }
  if (!isRecord(parsed.value)) return { ok: false, error: strict.error };

  const rawClaims = asArray(parsed.value['claims']);
  const claims =
    rawClaims === null
      ? []
      : rawClaims.map((claim, index) =>
          isRecord(claim) ? { ...claim, id: `${options.sectionId}:c${index + 1}` } : claim,
        );
  const synthetic: Record<string, unknown> = {
    tldr: 'One section answered at a time.',
    sections: [
      {
        sectionId: options.sectionId,
        summary: parsed.value['summary'],
        claims,
      },
    ],
    terms: [],
    openQuestions: [],
  };

  const salvaged = salvageBriefCandidate(synthetic, {
    sectionIds: [options.sectionId],
    ...(options.groundingText === undefined ? {} : { groundingText: options.groundingText }),
    ...(options.sectionRole === undefined
      ? {}
      : { sectionRoles: new Map([[options.sectionId, options.sectionRole]]) }),
  });
  if (!salvaged.ok) return { ok: false, error: salvaged.error };

  const section = salvaged.value.brief.sections[0];
  if (section === undefined) return { ok: false, error: strict.error };
  return { ok: true, value: { section, report: salvaged.value.report } };
}

/**
 * Keep every warning line except those describing `sectionId`, then add the
 * lines the regenerated section produced. Used when one section is replaced:
 * its old repair note is stale, every other section's note still applies.
 */
export function mergeSalvageWarnings(
  existing: readonly string[] | undefined,
  replacement: readonly string[] | undefined,
  sectionId: string,
): string[] {
  const marker = `Section ${sectionId}:`;
  const kept = (existing ?? []).filter((line) => !line.startsWith(marker));
  const added = (replacement ?? []).filter((line) => line.startsWith(marker));
  return dedupeLines([...kept, ...added]).slice(0, MAX_BRIEF_WARNINGS);
}
