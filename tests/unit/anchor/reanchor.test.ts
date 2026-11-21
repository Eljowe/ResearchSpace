import { describe, expect, it } from 'vitest';
import { reanchor, type StoredAnchor } from '../../../src/lib/anchor/reanchor';
import { resolveQuote } from '../../../src/lib/anchor/resolve';
import type { DocIndex } from '../../../src/lib/anchor/types';
import { buildDoc } from './helpers';

const OPENING = 'Earlier work processed each token from left to right without any recurrence.';
const QUOTE =
  'We observe that the proposed attention mechanism improves translation quality on every ' +
  'benchmark we evaluate.';
const CLOSING =
  'The encoder maps the input tokens into a continuous representation of the sequence.';
const LAST = 'We trained the model on eight GPUs for twelve hours and report the results below.';

/** One interior word changed: the quote text drifts, the context survives. */
const DRIFTED_QUOTE = QUOTE.replace('every', 'each');
/** Replaces the opening, so the stored 32-char prefix is no longer present. */
const REPLACED_OPENING =
  'A different opening paragraph now precedes the quoted sentence in this extraction.';
/** Replaces the closing, so the stored 32-char suffix is no longer present. */
const REPLACED_CLOSING =
  'A different closing paragraph now follows the quoted sentence in this extraction.';
/** Same length ballpark, unrelated words: far below the 0.90 similarity line. */
const REPLACED_QUOTE =
  'A completely unrelated sentence about cooking pasta with tomato sauce and basil stands here.';
/** A re-extraction that adds a header line ahead of the first item. */
const HEADER =
  'Synthetic header line that a changed extractor version could emit ahead of the body text.';

const SOURCE = [OPENING, QUOTE, CLOSING, LAST];

const base = buildDoc(SOURCE, { perPage: 1 });
const shifted = buildDoc([HEADER, ...SOURCE], { perPage: 1 });
const drifted = buildDoc([OPENING, DRIFTED_QUOTE, CLOSING, LAST], { perPage: 1 });
const movedPrefix = buildDoc([REPLACED_OPENING, DRIFTED_QUOTE, REPLACED_CLOSING, LAST], {
  perPage: 1,
});
const replacedMiddle = buildDoc([OPENING, REPLACED_QUOTE, CLOSING, LAST], { perPage: 1 });

/** The stored anchor the app would have written for `quote` in `doc`. */
function store(doc: DocIndex, quote: string, pageHint: number): StoredAnchor {
  const match = resolveQuote(doc, quote, { pageHint });
  if (match === null) throw new Error(`test setup: "${quote.slice(0, 24)}..." did not resolve`);
  return {
    sourceId: 'source-1',
    page: match.page,
    rects: match.rects,
    quote: match.quote,
    prefix: match.prefix,
    suffix: match.suffix,
    method: match.method,
    confidence: match.confidence,
    charStart: match.charStart,
    charEnd: match.charEnd,
    sectionId: null,
  };
}

const anchor = store(base, QUOTE, 2);
/** An anchor persisted without context, e.g. an older annotation near offset 0. */
const contextless: StoredAnchor = { ...anchor, prefix: '', suffix: '' };

interface Expectation {
  status: 'reanchored' | 'orphan';
  method?: 'exact' | 'context';
  confidence?: number;
  reason?: 'no-exact' | 'no-context' | 'quote-missing';
  /** Expected `match.quote` in the new document, when re-anchored. */
  quote?: string;
}

interface Case {
  label: string;
  anchor: StoredAnchor;
  next: DocIndex;
  expected: Expectation;
}

const CASES: Case[] = [
  {
    label: 'exact re-find after a header shifted every offset',
    anchor,
    next: shifted,
    expected: { status: 'reanchored', method: 'exact', confidence: 1, quote: QUOTE },
  },
  {
    label: 'context re-find after one quoted word changed, prefix and suffix intact',
    anchor,
    next: drifted,
    expected: { status: 'reanchored', method: 'context', confidence: 0.75, quote: DRIFTED_QUOTE },
  },
  {
    label: 'orphan when both the prefix and the suffix moved with their paragraphs',
    anchor,
    next: movedPrefix,
    expected: { status: 'orphan', reason: 'no-context' },
  },
  {
    label: 'orphan when the middle drifts below 0.90 similarity',
    anchor,
    next: replacedMiddle,
    expected: { status: 'orphan', reason: 'quote-missing' },
  },
  {
    label: 'orphan when the quote is gone and no context was stored',
    anchor: contextless,
    next: drifted,
    expected: { status: 'orphan', reason: 'no-exact' },
  },
];

const NOW = new Date('2026-11-21T10:00:00.000Z');

describe('reanchor', () => {
  it.each(CASES.map((row) => ({ ...row, name: row.label })))(
    'handles "$name"',
    ({ anchor: stored, next, expected }) => {
      const outcome = reanchor(stored, next, { now: NOW });

      expect(outcome.status).toBe(expected.status);

      if (expected.status === 'orphan') {
        if (outcome.status !== 'orphan') throw new Error('expected an orphan outcome');
        expect(outcome.reason).toBe(expected.reason);
        expect(outcome.orphanedAt).toBe('2026-11-21T10:00:00.000Z');
        return;
      }

      if (outcome.status !== 'reanchored') throw new Error('expected a re-anchored outcome');
      expect(outcome.method).toBe(expected.method);
      expect(outcome.match.method).toBe(expected.method);
      expect(outcome.match.confidence).toBe(expected.confidence);
      expect(outcome.match.quote).toBe(expected.quote);
      expect(outcome.match.charStart).toBe(next.docText.indexOf(expected.quote ?? ''));
      expect(outcome.match.charEnd).toBe(
        next.docText.indexOf(expected.quote ?? '') + (expected.quote ?? '').length,
      );
      expect(outcome.match.page).toBe(next.pageAt(outcome.match.charStart));
      expect(outcome.match.rects.length).toBeGreaterThan(0);
      expect(outcome.match.prefix.length).toBeLessThanOrEqual(32);
      expect(outcome.match.suffix.length).toBeLessThanOrEqual(32);
    },
  );

  it('takes the earliest occurrence when the quote is ambiguous', () => {
    const repeated = buildDoc([QUOTE, OPENING, QUOTE], { perPage: 1 });
    const stored = store(repeated, QUOTE, 1);
    const next = buildDoc([HEADER, QUOTE, OPENING, QUOTE], { perPage: 1 });

    const outcome = reanchor(stored, next, { now: NOW });

    if (outcome.status !== 'reanchored') throw new Error('expected a re-anchored outcome');
    expect(outcome.match.charStart).toBe(next.docText.indexOf(QUOTE));
    expect(outcome.match.charStart).toBe(next.docText.indexOf(HEADER) + HEADER.length + 1);
  });

  it('never drops a claim: one outcome per call, orphans carry an ISO timestamp and a reason', () => {
    const reasons = new Set(['no-exact', 'no-context', 'quote-missing']);

    for (const row of CASES) {
      const outcome = reanchor(row.anchor, row.next, { now: NOW });

      if (outcome.status === 'orphan') {
        expect(reasons.has(outcome.reason)).toBe(true);
        expect(Number.isNaN(Date.parse(outcome.orphanedAt))).toBe(false);
        expect(outcome.orphanedAt).toBe(NOW.toISOString());
      } else {
        expect(['exact', 'context']).toContain(outcome.method);
        expect(outcome.match.charEnd).toBeGreaterThan(outcome.match.charStart);
      }
    }
  });

  it('is deterministic: the same input and clock give the same outcome', () => {
    for (const row of CASES) {
      const first = reanchor(row.anchor, row.next, { now: NOW });
      const second = reanchor(row.anchor, row.next, { now: NOW });
      expect(second).toEqual(first);
    }
  });

  it('re-finds when the stored prefix spans a hyphenated line break', () => {
    // The store kept the original text, so its prefix reads "atten- tion"; the
    // re-extracted document normalises the same words to "attention".
    const hyphenated = 'The earlier paragraphs lead up to atten-\ntion.';
    const source = buildDoc([hyphenated, QUOTE, CLOSING], { perPage: 1 });
    const stored = store(source, QUOTE, 2);
    expect(stored.prefix).toContain('atten- ');

    const next = buildDoc(
      ['The earlier paragraphs lead up to attention.', DRIFTED_QUOTE, CLOSING],
      { perPage: 1 },
    );
    const outcome = reanchor(stored, next, { now: NOW });

    if (outcome.status !== 'reanchored') throw new Error('expected a re-anchored outcome');
    expect(outcome.method).toBe('context');
    expect(outcome.match.quote).toBe(DRIFTED_QUOTE);
    expect(outcome.match.charStart).toBe(next.docText.indexOf(DRIFTED_QUOTE));
  });

  it('re-finds from the prefix alone when inserted page furniture splits off the suffix', () => {
    // A running header lands between the quote and the sentence that used to
    // follow it, so the suffix is out of the window; the prefix still holds.
    const next = buildDoc(
      [OPENING, DRIFTED_QUOTE, `Page header for the next page. ${HEADER}`, CLOSING, LAST],
      { perPage: 1 },
    );
    const outcome = reanchor(anchor, next, { now: NOW });

    if (outcome.status !== 'reanchored') throw new Error('expected a re-anchored outcome');
    expect(outcome.method).toBe('context');
    expect(outcome.match.quote).toBe(DRIFTED_QUOTE);
    expect(outcome.match.charStart).toBe(next.docText.indexOf(DRIFTED_QUOTE));
    expect(outcome.match.charEnd).toBe(next.docText.indexOf(DRIFTED_QUOTE) + DRIFTED_QUOTE.length);
  });

  it('keeps the default clock on the ISO-8601 UTC form', () => {
    const outcome = reanchor(contextless, drifted);

    if (outcome.status !== 'orphan') throw new Error('expected an orphan outcome');
    expect(outcome.orphanedAt).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u);
  });
});
