import { describe, expect, it } from 'vitest';
import {
  FIND_MATCH_LIMIT,
  findInText,
  findStatusLabel,
  nextIndex,
} from '../../../src/features/reader/findModel';

describe('findInText', () => {
  it('matches case-insensitively and returns original offsets', () => {
    const matches = findInText('Sparse Routing in Transformers', 'routing');
    expect(matches).toEqual([{ start: 7, end: 14 }]);
  });

  it('matches a lower-case query inside upper-case text', () => {
    expect(findInText('ROUTING', 'routing')).toEqual([{ start: 0, end: 7 }]);
  });

  it('ignores diacritics on either side', () => {
    const cases: Array<{ label: string; text: string; query: string; expected: unknown }> = [
      {
        label: 'accented text, plain query',
        text: 'Le café est ouvert',
        query: 'CAFE',
        expected: [{ start: 3, end: 7 }],
      },
      {
        label: 'plain text, accented query',
        text: 'The cafe is open',
        query: 'café',
        expected: [{ start: 4, end: 8 }],
      },
      {
        label: 'combining marks inside the text',
        text: 'naïve approach',
        query: 'naive',
        expected: [{ start: 0, end: 5 }],
      },
    ];

    for (const { label, text, query, expected } of cases) {
      expect(findInText(text, query), label).toEqual(expected);
    }
  });

  it('returns every non-overlapping match', () => {
    expect(findInText('aaaa', 'aa')).toEqual([
      { start: 0, end: 2 },
      { start: 2, end: 4 },
    ]);
    expect(findInText('cat cat cat', 'cat')).toHaveLength(3);
  });

  it('caps the result set but still finds matches past the cap', () => {
    const text = 'a a a a a';
    expect(findInText(text, 'a', 2)).toHaveLength(2);
    expect(findInText(text, 'a', 0)).toEqual([]);
    expect(findInText('a'.repeat(FIND_MATCH_LIMIT + 50), 'a')).toHaveLength(FIND_MATCH_LIMIT);
  });

  it('returns nothing for an empty query, empty text or no match', () => {
    expect(findInText('some text', '   ')).toEqual([]);
    expect(findInText('', 'text')).toEqual([]);
    expect(findInText('some text', 'missing')).toEqual([]);
  });

  it('trims surrounding whitespace from the query', () => {
    expect(findInText('routing policy', '  routing  ')).toEqual([{ start: 0, end: 7 }]);
  });
});

describe('nextIndex', () => {
  const cases: Array<{
    label: string;
    current: number;
    total: number;
    direction: 'next' | 'previous';
    expected: number;
  }> = [
    { label: 'next moves forward', current: 0, total: 3, direction: 'next', expected: 1 },
    { label: 'previous moves back', current: 1, total: 3, direction: 'previous', expected: 0 },
    { label: 'next wraps at the end', current: 2, total: 3, direction: 'next', expected: 0 },
    {
      label: 'previous wraps at the start',
      current: 0,
      total: 3,
      direction: 'previous',
      expected: 2,
    },
    {
      label: 'a missing index starts at the first match going forward',
      current: -1,
      total: 3,
      direction: 'next',
      expected: 0,
    },
    {
      label: 'a missing index starts at the last match going back',
      current: -1,
      total: 3,
      direction: 'previous',
      expected: 2,
    },
    {
      label: 'a stale index restarts at the first match going forward',
      current: 99,
      total: 3,
      direction: 'next',
      expected: 0,
    },
    {
      label: 'a stale index restarts at the last match going back',
      current: 99,
      total: 3,
      direction: 'previous',
      expected: 2,
    },
    {
      label: 'one match stays put going forward',
      current: 0,
      total: 1,
      direction: 'next',
      expected: 0,
    },
    {
      label: 'one match stays put going back',
      current: 0,
      total: 1,
      direction: 'previous',
      expected: 0,
    },
    { label: 'no matches yields -1', current: 0, total: 0, direction: 'next', expected: -1 },
  ];

  it.each(cases)('$label', ({ current, total, direction, expected }) => {
    expect(nextIndex(current, total, direction)).toBe(expected);
  });
});

describe('findStatusLabel', () => {
  const cases: Array<{ label: string; index: number; total: number; expected: string }> = [
    { label: 'first of many', index: 0, total: 12, expected: '1 of 12' },
    { label: 'third of many', index: 2, total: 12, expected: '3 of 12' },
    { label: 'no active match reads as the first', index: -1, total: 5, expected: '1 of 5' },
    { label: 'a stale index clamps to the last', index: 99, total: 5, expected: '5 of 5' },
    { label: 'no matches', index: 0, total: 0, expected: 'No matches' },
  ];

  it.each(cases)('$label', ({ index, total, expected }) => {
    expect(findStatusLabel(index, total)).toBe(expected);
  });
});
