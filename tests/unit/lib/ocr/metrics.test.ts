/**
 * OCR eval metrics (TASKS M8-06).
 *
 * The numbers here are the ones `npm run eval:ocr` prints, so every case is
 * about the definition of "wrong", not about a PDF: no fixture, no engine.
 */

import { describe, expect, it } from 'vitest';
import { buildDocIndex } from '../../../../src/lib/anchor/docIndex';
import type { LayoutItem, PaperLayout } from '../../../../src/lib/anchor/types';
import {
  MAX_SENTENCE_CHARS,
  MIN_SENTENCE_CHARS,
  anchorResolveReport,
  characterErrorRate,
  combineErrorRates,
  normaliseForMetrics,
  sampleGroundTruthSentences,
  wordErrorRate,
} from '../../../../src/lib/ocr/metrics';

interface RateCase {
  readonly name: string;
  readonly reference: string;
  readonly hypothesis: string;
  readonly errors: number;
  readonly length: number;
  readonly rate: number;
}

const WORD_CASES: readonly RateCase[] = [
  {
    name: 'identical text has no errors',
    reference: 'the cat sat on the mat',
    hypothesis: 'the cat sat on the mat',
    errors: 0,
    length: 6,
    rate: 0,
  },
  {
    name: 'both empty is 0, not NaN',
    reference: '',
    hypothesis: '',
    errors: 0,
    length: 0,
    rate: 0,
  },
  {
    name: 'whitespace-only normalises to empty',
    reference: ' \n\t ',
    hypothesis: '\r\n  ',
    errors: 0,
    length: 0,
    rate: 0,
  },
  {
    name: 'hypothesis when the reference is empty counts every word',
    reference: '',
    hypothesis: 'two words',
    errors: 2,
    length: 0,
    rate: 1,
  },
  {
    name: 'missing hypothesis counts every reference word',
    reference: 'two words',
    hypothesis: '',
    errors: 2,
    length: 2,
    rate: 1,
  },
  {
    name: 'one substitution',
    reference: 'the cat sat on the mat',
    hypothesis: 'the dog sat on the mat',
    errors: 1,
    length: 6,
    rate: 1 / 6,
  },
  {
    name: 'one insertion',
    reference: 'a b c',
    hypothesis: 'a b extra c',
    errors: 1,
    length: 3,
    rate: 1 / 3,
  },
  {
    name: 'one deletion',
    reference: 'a b c d',
    hypothesis: 'a b d',
    errors: 1,
    length: 4,
    rate: 0.25,
  },
  {
    name: 'a transposition is two edits, not one',
    reference: 'the quick brown fox',
    hypothesis: 'the quick fox brown',
    errors: 2,
    length: 4,
    rate: 0.5,
  },
  {
    name: 'rate is clamped at 1',
    reference: 'a',
    hypothesis: 'b c d e',
    errors: 4,
    length: 1,
    rate: 1,
  },
  {
    name: 'a broken-line hyphen is already one word',
    reference: 'atten-\ntion is here',
    hypothesis: 'attention is here',
    errors: 0,
    length: 3,
    rate: 0,
  },
  {
    name: 'smart quotes normalise, case does not',
    reference: 'It\u2019s a test',
    hypothesis: "It's a test",
    errors: 0,
    length: 3,
    rate: 0,
  },
];

const CHARACTER_CASES: readonly RateCase[] = [
  { name: 'identical', reference: 'abcdef', hypothesis: 'abcdef', errors: 0, length: 6, rate: 0 },
  { name: 'both empty', reference: '', hypothesis: '', errors: 0, length: 0, rate: 0 },
  {
    name: 'one substitution',
    reference: 'abcdef',
    hypothesis: 'abXdef',
    errors: 1,
    length: 6,
    rate: 1 / 6,
  },
  {
    name: 'one insertion',
    reference: 'abc',
    hypothesis: 'abxc',
    errors: 1,
    length: 3,
    rate: 1 / 3,
  },
  { name: 'one deletion', reference: 'abcd', hypothesis: 'abd', errors: 1, length: 4, rate: 0.25 },
  {
    name: 'a transposition is two edits',
    reference: 'abcd',
    hypothesis: 'abdc',
    errors: 2,
    length: 4,
    rate: 0.5,
  },
  {
    name: 'rate is clamped at 1',
    reference: 'a',
    hypothesis: 'xyz',
    errors: 3,
    length: 1,
    rate: 1,
  },
  {
    name: 'a ligature normalises to its letters',
    reference: '\uFB01sh',
    hypothesis: 'fish',
    errors: 0,
    length: 4,
    rate: 0,
  },
];

function expectRate(actual: { errors: number; length: number; rate: number }, expected: RateCase) {
  expect(actual.errors, `${expected.name}: errors`).toBe(expected.errors);
  expect(actual.length, `${expected.name}: length`).toBe(expected.length);
  expect(actual.rate, `${expected.name}: rate`).toBeCloseTo(expected.rate, 10);
}

describe('wordErrorRate', () => {
  for (const testCase of WORD_CASES) {
    it(testCase.name, () => {
      expectRate(wordErrorRate(testCase.reference, testCase.hypothesis), testCase);
    });
  }
});

describe('characterErrorRate', () => {
  for (const testCase of CHARACTER_CASES) {
    it(testCase.name, () => {
      expectRate(characterErrorRate(testCase.reference, testCase.hypothesis), testCase);
    });
  }
});

describe('normaliseForMetrics', () => {
  it('is the anchor layer normalisation', () => {
    expect(normaliseForMetrics('\uFB01sh  and\r\nchips\u00A0here')).toBe('fish and chips here');
  });
});

describe('combineErrorRates', () => {
  it('adds errors and lengths, then recomputes the rate', () => {
    const combined = combineErrorRates([
      { errors: 1, length: 10, rate: 0.1 },
      { errors: 2, length: 30, rate: 2 / 30 },
    ]);
    expect(combined.errors).toBe(3);
    expect(combined.length).toBe(40);
    expect(combined.rate).toBeCloseTo(3 / 40, 10);
  });

  it('clamps the combined rate like a single comparison', () => {
    const combined = combineErrorRates([
      { errors: 5, length: 0, rate: 1 },
      { errors: 0, length: 2, rate: 0 },
    ]);
    expect(combined.rate).toBe(1);
  });

  it('an empty list is zero', () => {
    expect(combineErrorRates([])).toEqual({ errors: 0, length: 0, rate: 0 });
  });
});

/** A single sentence of exactly `length` characters, with no internal break. */
function sentenceOf(length: number): string {
  return `${'S'.repeat(length - 1)}.`;
}

describe('sampleGroundTruthSentences', () => {
  const joined = (sentences: readonly string[]): string => sentences.join(' ');

  it('keeps sentences inside the 40-240 character window', () => {
    const below = sentenceOf(MIN_SENTENCE_CHARS - 1);
    const shortest = sentenceOf(MIN_SENTENCE_CHARS);
    const longest = sentenceOf(MAX_SENTENCE_CHARS);
    const above = sentenceOf(MAX_SENTENCE_CHARS + 1);

    const sample = sampleGroundTruthSentences(
      joined([below, shortest, longest, above]),
      Number.MAX_SAFE_INTEGER,
    );
    expect(sample).toEqual([shortest, longest]);
  });

  it('drops a sentence resolveQuote would refuse for length', () => {
    // 36 words, 72 characters: inside the window but over the resolver's 35-word cap.
    const tooManyWords = `${'a '.repeat(35)}a.`;
    const valid = sentenceOf(MIN_SENTENCE_CHARS);

    expect(sampleGroundTruthSentences(joined([tooManyWords, valid]), 10)).toEqual([valid]);
  });

  it('is deterministic and limit takes a prefix of the same order', () => {
    const text = joined([
      'Alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu.',
      'Second sentence about a completely different subject in the same text here.',
      'Third one: the third sentence is also long enough for the window of forty.',
      'Fourth sentence appears last but the hash decides where it lands in order.',
      'Fifth sentence closes the sample text with enough characters to be kept.',
    ]);

    const all = sampleGroundTruthSentences(text, 10);
    expect(all).toHaveLength(5);
    expect(sampleGroundTruthSentences(text, 10)).toEqual(all);
    expect(sampleGroundTruthSentences(text, 2)).toEqual(all.slice(0, 2));
    expect(new Set(all).size).toBe(all.length);
  });

  it('deduplicates repeated sentences', () => {
    const sentence = sentenceOf(80);
    expect(sampleGroundTruthSentences(`${sentence} ${sentence}`, 10)).toEqual([sentence]);
  });

  it('returns nothing for an empty text or a non-positive limit', () => {
    expect(sampleGroundTruthSentences('', 10)).toEqual([]);
    expect(sampleGroundTruthSentences(sentenceOf(80), 0)).toEqual([]);
    expect(sampleGroundTruthSentences(sentenceOf(80), -3)).toEqual([]);
  });
});

function layoutFor(docText: string): PaperLayout {
  const items: LayoutItem[] = [];
  let offset = 0;
  let y = 0;
  for (const line of docText.split('\n')) {
    items.push({
      page: 1,
      x: 0,
      y,
      w: Math.max(1, line.length * 5),
      h: 10,
      str: line,
      charStart: offset,
      charEnd: offset + line.length,
      fontSize: 10,
      bold: false,
    });
    offset += line.length + 1;
    y += 12;
  }
  return { pageCount: 1, pages: [{ page: 1, width: 612, height: 792 }], items };
}

describe('anchorResolveReport', () => {
  const docText = [
    'The quick brown fox jumps over the lazy dog.',
    'statistical significance was assessed with a two sided test.',
    'Nothing else is written in this synthetic document.',
  ].join('\n');
  const doc = buildDocIndex({ docText, layout: layoutFor(docText) });

  const exactSentence = 'The quick brown fox jumps over the lazy dog.';
  const fuzzySentence = 'statistical significance was assessed with a twa sided test.';
  const absentSentence = 'Zebras migrate across the Serengeti each dry season.';

  it('counts one exact, one fuzzy and one orphan', () => {
    const report = anchorResolveReport(doc, [exactSentence, fuzzySentence, absentSentence]);
    expect(report.total).toBe(3);
    expect(report.exact).toBe(1);
    expect(report.fuzzy).toBe(1);
    expect(report.orphan).toBe(1);
    expect(report.rate).toBeCloseTo(2 / 3, 10);
    expect(report.docLength).toBe(docText.length);
    // The absent sentence has no rough location either, so no offset is reported.
    expect(report.orphanMedianOffset).toBeNull();
  });

  it('an empty sample resolves to zero and a zero rate', () => {
    expect(anchorResolveReport(doc, [])).toMatchObject({
      total: 0,
      exact: 0,
      fuzzy: 0,
      orphan: 0,
      rate: 0,
      orphanMedianOffset: null,
    });
  });

  it('reports the offset of an unresolved sample the loose probe can still place', () => {
    // The first four tokens anchor the fuzzy seed; the mangled tail is 8 edits
    // over 65 characters, so the app's 0.90 threshold refuses it and the 0.50
    // diagnostic probe still finds where it sits.
    const mangled = 'statistical significance was assessed wiht a teh twoo sidded tst.';
    const report = anchorResolveReport(doc, [mangled]);
    expect(report.orphan).toBe(1);
    expect(report.exact).toBe(0);
    expect(report.fuzzy).toBe(0);
    expect(report.orphanMedianOffset).toBe(docText.indexOf('statistical'));
  });
});
