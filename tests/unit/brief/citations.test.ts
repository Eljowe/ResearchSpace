import { describe, expect, it } from 'vitest';
import {
  fitSentenceQuote,
  resolveCitedQuotes,
  type LocalSentenceIndex,
} from '../../../src/lib/brief/citations';

/** `count` whitespace-separated words, each `${prefix}${n}`. */
function words(count: number, prefix = 'w'): string {
  return Array.from({ length: count }, (_, index) => `${prefix}${index + 1}`).join(' ');
}

/** A sentence whose words are single repeated letters of the given lengths. */
function sentenceOfLengths(lengths: readonly number[]): string {
  return lengths.map((length) => 'x'.repeat(length)).join(' ');
}

function indexOf(sectionId: string, sentences: readonly string[]): LocalSentenceIndex[] {
  return [{ sectionId, sentences }];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function makeClaim(cites: unknown, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { id: 'c1', text: 'The method is described.', kind: 'claim', cites, ...extra };
}

function makeCandidate(sectionId: string, claims: readonly unknown[]): Record<string, unknown> {
  return {
    tldr: 'A short summary of the paper.',
    sections: [{ sectionId, summary: 'A short section summary.', claims: [...claims] }],
    terms: [],
    openQuestions: [],
  };
}

function firstSection(result: unknown): Record<string, unknown> {
  if (!isRecord(result)) throw new Error('expected an object candidate');
  const sections = result['sections'];
  if (!Array.isArray(sections)) throw new Error('expected a sections array');
  const list: unknown[] = sections;
  const section = list[0];
  if (!isRecord(section)) throw new Error('expected a section object');
  return section;
}

function claimsOf(result: unknown): Record<string, unknown>[] {
  const claims = firstSection(result)['claims'];
  if (!Array.isArray(claims)) throw new Error('expected a claims array');
  const list: unknown[] = claims;
  return list.filter(isRecord);
}

function onlyClaim(result: unknown): Record<string, unknown> {
  const claims = claimsOf(result);
  const claim = claims[0];
  if (claim === undefined || claims.length !== 1) throw new Error('expected exactly one claim');
  return claim;
}

function quoteTexts(claim: Record<string, unknown>): string[] {
  const quotes = claim['quotes'];
  if (!Array.isArray(quotes)) throw new Error('expected a quotes array');
  const list: unknown[] = quotes;
  const texts: string[] = [];
  for (const quote of list) {
    if (isRecord(quote) && typeof quote['text'] === 'string') texts.push(quote['text']);
  }
  return texts;
}

describe('fitSentenceQuote', () => {
  it('rejects a five-word sentence', () => {
    expect(fitSentenceQuote(words(5))).toBeNull();
  });

  it('accepts an exact six-word sentence', () => {
    expect(fitSentenceQuote(words(6))).toBe(words(6));
  });

  it('keeps a 60-word sentence unchanged', () => {
    expect(fitSentenceQuote(words(60))).toBe(words(60));
  });

  it('truncates a 61-word sentence to its first 60 words', () => {
    expect(fitSentenceQuote(words(61))).toBe(words(60));
  });

  it('trims a 600-character sentence to at most 500 characters', () => {
    const source = words(60, 'abcdefghij');
    expect(source.length).toBeGreaterThan(600);

    const quote = fitSentenceQuote(source);
    expect(quote).not.toBeNull();
    if (quote === null) return;
    expect(quote.length).toBeLessThanOrEqual(500);
    expect(quote.split(' ').length).toBeGreaterThanOrEqual(6);
    expect(source.startsWith(quote)).toBe(true);
  });

  it('keeps a quote of exactly 500 characters', () => {
    const source = sentenceOfLengths([100, 80, 80, 80, 80, 75]);
    expect(source.length).toBe(500);

    expect(fitSentenceQuote(source)).toBe(source);
  });

  it('drops trailing words to fit 500 characters, stopping at six words', () => {
    const source = sentenceOfLengths([100, 80, 80, 80, 80, 75, 5]);
    const expected = sentenceOfLengths([100, 80, 80, 80, 80, 75]);

    expect(fitSentenceQuote(source)).toBe(expected);
  });

  it('returns null when six words still exceed 500 characters', () => {
    expect(fitSentenceQuote(sentenceOfLengths([100, 80, 80, 80, 80, 81]))).toBeNull();
  });

  it('trims surrounding whitespace and joins with single spaces', () => {
    expect(fitSentenceQuote('  one two three four five six  ')).toBe('one two three four five six');
  });

  it('rejects a blank sentence', () => {
    expect(fitSentenceQuote('   ')).toBeNull();
  });
});

describe('resolveCitedQuotes', () => {
  it('maps a numeric cite to the 1-based sentence', () => {
    const index = indexOf('s1', [words(6, 'a'), words(6, 'b')]);

    const result = resolveCitedQuotes(makeCandidate('s1', [makeClaim([2])]), index);

    expect(quoteTexts(onlyClaim(result))).toEqual([words(6, 'b')]);
  });

  it('accepts numeric-string cites', () => {
    const index = indexOf('s1', [words(6, 'a'), words(6, 'b')]);

    const result = resolveCitedQuotes(makeCandidate('s1', [makeClaim(['2'])]), index);

    expect(quoteTexts(onlyClaim(result))).toEqual([words(6, 'b')]);
  });

  it('ignores zero, negative, out-of-range, duplicate, NaN and non-numeric cites', () => {
    const index = indexOf('s1', [words(6, 'a'), words(6, 'b')]);

    const result = resolveCitedQuotes(
      makeCandidate('s1', [makeClaim([0, -1, 99, 1, 1, Number.NaN, 2.5, 'nope', null, {}])]),
      index,
    );

    expect(quoteTexts(onlyClaim(result))).toEqual([words(6, 'a')]);
  });

  it('produces one quote per distinct cite', () => {
    const index = indexOf('s1', [words(6, 'a'), words(6, 'b')]);

    const result = resolveCitedQuotes(makeCandidate('s1', [makeClaim([1, 2])]), index);

    expect(quoteTexts(onlyClaim(result))).toEqual([words(6, 'a'), words(6, 'b')]);
  });

  it('keeps at most three quotes', () => {
    const index = indexOf('s1', [words(6, 'a'), words(6, 'b'), words(6, 'c'), words(6, 'd')]);

    const result = resolveCitedQuotes(makeCandidate('s1', [makeClaim([1, 2, 3, 4])]), index);

    expect(quoteTexts(onlyClaim(result))).toEqual([words(6, 'a'), words(6, 'b'), words(6, 'c')]);
  });

  it('merges a short sentence with the next one', () => {
    const index = indexOf('s1', ['tiny one', 'two three four five']);

    const result = resolveCitedQuotes(makeCandidate('s1', [makeClaim([1])]), index);

    expect(quoteTexts(onlyClaim(result))).toEqual(['tiny one two three four five']);
  });

  it('deduplicates by quote text', () => {
    const sentence = 'same words one two three four';
    const index = indexOf('s1', [sentence, sentence]);

    const result = resolveCitedQuotes(makeCandidate('s1', [makeClaim([1, 2])]), index);

    expect(quoteTexts(onlyClaim(result))).toEqual([sentence]);
  });

  it('drops a cite whose merged sentences are still under six words', () => {
    const index = indexOf('s1', [
      'one two',
      'three four',
      'five',
      'six seven eight nine ten eleven',
    ]);

    const result = resolveCitedQuotes(makeCandidate('s1', [makeClaim([1])]), index);

    expect(claimsOf(result)).toHaveLength(0);
  });

  it('drops a short final sentence with no following sentence', () => {
    const index = indexOf('s1', [words(6, 'a'), 'tiny end']);

    const result = resolveCitedQuotes(makeCandidate('s1', [makeClaim([2])]), index);

    expect(claimsOf(result)).toHaveLength(0);
  });

  it('trims a cited sentence longer than 60 words', () => {
    const index = indexOf('s1', [words(61, 'a')]);

    const result = resolveCitedQuotes(makeCandidate('s1', [makeClaim([1])]), index);

    expect(quoteTexts(onlyClaim(result))).toEqual([words(60, 'a')]);
  });

  it('keeps a claim without cites untouched', () => {
    const claim: Record<string, unknown> = {
      id: 'c1',
      text: 'The method is described.',
      kind: 'claim',
      quotes: [{ text: words(6, 'q') }],
    };
    const candidate = makeCandidate('s1', [claim]);

    const result = resolveCitedQuotes(candidate, indexOf('s1', [words(6, 'a')]));

    expect(result).toBe(candidate);
    expect(quoteTexts(onlyClaim(result))).toEqual([words(6, 'q')]);
  });

  it('keeps existing quotes when cites produce no quote', () => {
    const claim = makeClaim([99], { quotes: [{ text: words(6, 'q') }] });

    const result = resolveCitedQuotes(makeCandidate('s1', [claim]), indexOf('s1', [words(6, 'a')]));

    const resolved = onlyClaim(result);
    expect('cites' in resolved).toBe(false);
    expect(quoteTexts(resolved)).toEqual([words(6, 'q')]);
  });

  it('drops a claim with neither cites nor quotes', () => {
    const claim: Record<string, unknown> = {
      id: 'c1',
      text: 'The method is described.',
      kind: 'claim',
    };

    const result = resolveCitedQuotes(makeCandidate('s1', [claim]), indexOf('s1', [words(6, 'a')]));

    expect(claimsOf(result)).toHaveLength(0);
  });

  it('leaves a section with an unknown id untouched for the validator', () => {
    const candidate = makeCandidate('s9', [makeClaim([1])]);

    const result = resolveCitedQuotes(candidate, indexOf('s1', [words(6, 'a')]));

    expect(result).toBe(candidate);
    expect(onlyClaim(result)['cites']).toEqual([1]);
  });

  it('returns non-object candidates unchanged', () => {
    const index = indexOf('s1', [words(6, 'a')]);

    expect(resolveCitedQuotes(null, index)).toBeNull();
    expect(resolveCitedQuotes(42, index)).toBe(42);
    expect(resolveCitedQuotes('brief', index)).toBe('brief');

    const list: unknown[] = [];
    expect(resolveCitedQuotes(list, index)).toBe(list);
  });

  it('never mutates its input', () => {
    const candidate = makeCandidate('s1', [
      makeClaim([1]),
      makeClaim([99], { id: 'c2' }),
      { id: 'c3', text: 'A claim without cites.', kind: 'claim' },
    ]);
    const snapshot = JSON.parse(JSON.stringify(candidate));

    const result = resolveCitedQuotes(candidate, indexOf('s1', [words(6, 'a')]));

    expect(candidate).toEqual(snapshot);
    expect(JSON.stringify(candidate)).toContain('"cites"');
    expect(firstSection(result)).not.toBe(firstSection(candidate));
  });
});
