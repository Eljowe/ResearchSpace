import { describe, expect, it } from 'vitest';
import { findAllExact, resolveQuote, tokensForDoc } from '../../../src/lib/anchor/resolve';
import { QUOTE_MAX_CHARS, QUOTE_MAX_WORDS } from '../../../src/lib/brief/schema';
import { sampleArticle, sampleArticleText } from '../../../src/db/seed';
import { buildStubDocument } from '../../../src/features/reader/stubDoc';
import { buildDoc } from './helpers';

const SENTENCES = [
  'Transformers changed natural language processing.',
  'Attention is all you need.',
  'The model attends to every token in the sequence.',
] as const;

describe('resolveQuote exact pass', () => {
  const doc = buildDoc([...SENTENCES]);

  it.each([
    {
      label: 'verbatim sentence',
      quote: SENTENCES[0],
      expected: SENTENCES[0],
    },
    {
      label: 'whitespace and line breaks in the quote',
      quote: '  Attention   is all\nyou need.  ',
      expected: SENTENCES[1],
    },
    {
      label: 'sub-sentence span',
      quote: 'every token in the sequence',
      expected: 'every token in the sequence',
    },
  ])('resolves a $label to its original range', ({ quote, expected }) => {
    const match = resolveQuote(doc, quote);

    expect(match).not.toBeNull();
    expect(match?.method).toBe('exact');
    expect(match?.confidence).toBe(1);
    expect(match?.charStart).toBe(doc.docText.indexOf(expected));
    expect(match?.charEnd).toBe(doc.docText.indexOf(expected) + expected.length);
    expect(doc.docText.slice(match?.charStart ?? 0, match?.charEnd ?? 0)).toBe(expected);
    expect(match?.page).toBe(doc.pageAt(doc.docText.indexOf(expected)));
  });

  it('stores collapsed context around the match', () => {
    const match = resolveQuote(doc, SENTENCES[1]);

    expect(match?.prefix.endsWith('processing.')).toBe(true);
    expect(match?.suffix.startsWith('The model attends')).toBe(true);
    expect(match?.prefix.length).toBeLessThanOrEqual(32);
    expect(match?.suffix.length).toBeLessThanOrEqual(32);
    expect(match?.prefix).not.toContain('\n');
    expect(match?.quote).toBe(SENTENCES[1]);
  });

  it('resolves a quote hyphenated across a line break', () => {
    const hyphenated = buildDoc(['We pay atten-\ntion to the details of the model.']);
    const match = resolveQuote(hyphenated, 'attention to the details');

    expect(match?.method).toBe('exact');
    expect(hyphenated.docText.slice(match?.charStart ?? 0, match?.charEnd ?? 0)).toBe(
      'atten-\ntion to the details',
    );
  });

  it('resolves a quote written with ligatures in the source', () => {
    const ligature = 'The \uFB01nal \uFB02ow is stable across seeds.';
    const ligatureDoc = buildDoc([ligature]);
    const match = resolveQuote(ligatureDoc, 'The final flow is stable');

    expect(match?.method).toBe('exact');
    expect(match?.charStart).toBe(0);
    // One original ligature character expands to two normalised characters.
    expect(match?.charEnd).toBe('The \uFB01nal \uFB02ow is stable'.length);
    expect(match?.quote).toBe('The \uFB01nal \uFB02ow is stable');
  });

  it('resolves a quote with curly quotes and dashes', () => {
    const quoteDoc = buildDoc(['It\u2019s a \u201Cfine\u201D result \u2014 reported.']);
    const match = resolveQuote(quoteDoc, 'It\'s a "fine" result - reported.');

    expect(match?.method).toBe('exact');
    expect(match?.quote).toBe('It\u2019s a \u201Cfine\u201D result \u2014 reported.');
  });

  it('returns null for an empty or whitespace-only quote', () => {
    expect(resolveQuote(doc, '')).toBeNull();
    expect(resolveQuote(doc, '   \n\t ')).toBeNull();
  });

  it('rejects quotes over the brief schema caps', () => {
    expect(resolveQuote(doc, 'a'.repeat(QUOTE_MAX_CHARS + 1))).toBeNull();
    const tooManyWords = Array.from({ length: QUOTE_MAX_WORDS + 1 }, (_, index) => `w${index}`);
    expect(resolveQuote(doc, tooManyWords.join(' '))).toBeNull();
  });

  it('still accepts a quote at the brief schema caps', () => {
    const boundaryWords = Array.from({ length: QUOTE_MAX_WORDS }, (_, index) => `w${index}`);
    const wordBoundaryDoc = buildDoc([boundaryWords.join(' ')]);
    const wordMatch = resolveQuote(wordBoundaryDoc, boundaryWords.join(' '));

    expect(wordMatch?.method).toBe('exact');
    expect(wordMatch?.charStart).toBe(0);

    const charBoundaryDoc = buildDoc(['a'.repeat(QUOTE_MAX_CHARS)]);
    const charMatch = resolveQuote(charBoundaryDoc, 'a'.repeat(QUOTE_MAX_CHARS));

    expect(charMatch?.method).toBe('exact');
    expect(charMatch?.charEnd).toBe(QUOTE_MAX_CHARS);
  });
});

describe('resolveQuote ranking and ambiguity', () => {
  const repeated = 'A repeated sentence here.';
  const doc = buildDoc([repeated, repeated, repeated], { perPage: 1 });

  it('returns every exact occurrence in normalized offsets', () => {
    const spans = findAllExact(doc, repeated);

    expect(spans.map((span) => span.start)).toEqual([0, 26, 52]);
    expect(spans.map((span) => span.start + repeated.length)).toEqual(
      spans.map((span) => span.end),
    );
    expect(findAllExact(doc, repeated, 2)).toHaveLength(2);
    expect(findAllExact(doc, 'not present anywhere')).toEqual([]);
  });

  it('resolves an ambiguous quote to the earliest occurrence', () => {
    const match = resolveQuote(doc, repeated);

    expect(match?.charStart).toBe(0);
    expect(match?.page).toBe(1);
  });

  it('lets the page hint re-rank but never reject', () => {
    const hinted = resolveQuote(doc, repeated, { pageHint: 2 });
    const impossibleHint = resolveQuote(doc, repeated, { pageHint: 99 });

    expect(hinted?.charStart).toBe(26);
    expect(hinted?.method).toBe('exact');
    expect(impossibleHint?.method).toBe('exact');
    expect(impossibleHint?.charStart).toBe(52); // page 3 is nearest to 99
  });

  it('never uses the page hint to create a match', () => {
    expect(
      resolveQuote(doc, 'quantum entanglement in biological systems', { pageHint: 2 }),
    ).toBeNull();
  });

  it('caps exact occurrences at 50 by default', () => {
    const many = buildDoc(['x '.repeat(59) + 'x']);
    const spans = findAllExact(many, 'x');

    expect(spans).toHaveLength(50);
    expect(spans[49]?.start).toBe(98);
  });
});

describe('resolveQuote fuzzy pass', () => {
  it('accepts a quote with one dropped word', () => {
    const doc = buildDoc([
      'We propose a new architecture called the sparse mixture transformer which routes each token ' +
        'to a small number of experts and improves efficiency across benchmarks.',
    ]);
    const quote =
      'We propose a new architecture called the mixture transformer which routes each token to a ' +
      'small number of experts and improves efficiency across benchmarks.';
    const match = resolveQuote(doc, quote);

    expect(match?.method).toBe('fuzzy');
    expect(match?.confidence).toBeGreaterThanOrEqual(0.9);
    expect(match?.confidence).toBeLessThan(1);
    expect(match?.charStart).toBe(0);
    expect(match?.quote).toContain('mixture transformer');
  });

  it('accepts a similarity of 0.90 and rejects 0.89', () => {
    const base = 'x'.repeat(100);
    const doc = buildDoc([base]);

    const at90 = resolveQuote(doc, 'x'.repeat(90) + 'y'.repeat(10));
    expect(at90?.method).toBe('fuzzy');
    expect(at90?.confidence).toBe(0.9);
    expect(at90?.charStart).toBe(0);
    expect(at90?.charEnd).toBe(100);

    expect(resolveQuote(doc, 'x'.repeat(89) + 'y'.repeat(11))).toBeNull();
  });

  it('honours a custom minSimilarity', () => {
    const doc = buildDoc(['x'.repeat(100)]);
    const quote = 'x'.repeat(89) + 'y'.repeat(11);

    expect(resolveQuote(doc, quote)).toBeNull();
    expect(resolveQuote(doc, quote, { minSimilarity: 0.89 })?.confidence).toBe(0.89);
  });

  it('uses the page hint to break a fuzzy tie, never to accept', () => {
    const sentence =
      'The encoder stack repeats the same block six times and the decoder mirrors it.';
    const doc = buildDoc([sentence, sentence], { perPage: 1 });
    const secondStart = doc.docText.indexOf(sentence, 1);
    const quote = 'The encoder stack repeats the block six times and the decoder mirrors it.';

    const unhinted = resolveQuote(doc, quote);
    const hinted = resolveQuote(doc, quote, { pageHint: 2 });
    const impossibleHint = resolveQuote(doc, quote, { pageHint: 99 });

    expect(unhinted?.method).toBe('fuzzy');
    expect(unhinted?.charStart).toBeLessThan(secondStart);
    expect(hinted?.method).toBe('fuzzy');
    expect(hinted?.charStart).toBe(secondStart);
    expect(impossibleHint?.method).toBe('fuzzy');
  });

  it('returns null when nothing is close enough', () => {
    const doc = buildDoc([
      'Sparse routing keeps expert utilisation stable across three model sizes.',
    ]);

    expect(resolveQuote(doc, 'The results contradict the earlier findings entirely.')).toBeNull();
  });

  it('does not run fuzzy matching when an exact match exists', () => {
    const doc = buildDoc(['Exact quotes resolve first and fuzzy never runs here.']);
    const match = resolveQuote(doc, 'Exact quotes resolve first');

    expect(match?.method).toBe('exact');
    expect(match?.confidence).toBe(1);
  });
});

describe('tokensForDoc', () => {
  it('tokenises a document once and returns the same array afterwards', () => {
    const doc = buildDoc(['Attention is all you need.', 'The model attends to every token.']);

    const first = tokensForDoc(doc);
    const second = tokensForDoc(doc);

    expect(second).toBe(first);
    expect(first.map((token) => token.text)).toEqual([
      'Attention',
      'is',
      'all',
      'you',
      'need.',
      'The',
      'model',
      'attends',
      'to',
      'every',
      'token.',
    ]);
  });

  it('keeps a separate cache per document', () => {
    const sentences = ['Attention is all you need.'];
    const first = buildDoc(sentences);
    const second = buildDoc(sentences);

    expect(tokensForDoc(second)).not.toBe(tokensForDoc(first));
    expect(tokensForDoc(second).map((token) => token.text)).toEqual(
      tokensForDoc(first).map((token) => token.text),
    );
  });
});

describe('resolveQuote rect mapping', () => {
  it('maps the reader stub document to rects and pages', () => {
    const stub = buildStubDocument();
    const sentence = sampleArticle.paragraphs[0]?.sentences[0];

    expect(stub.index.docText).toBe(sampleArticleText);
    expect(stub.sentences.length).toBeGreaterThan(10);

    const match = sentence === undefined ? null : resolveQuote(stub.index, sentence);
    expect(match?.method).toBe('exact');
    expect(match?.charStart).toBe(0);
    expect(match?.page).toBe(1);
    expect(match?.rects).toHaveLength(1);
  });

  it('returns one rect per line for a multi-sentence quote', () => {
    const doc = buildDoc(
      ['First sentence about the method.', 'Second sentence about the result.'],
      { perPage: 2 },
    );
    const match = resolveQuote(
      doc,
      'First sentence about the method. Second sentence about the result.',
    );

    expect(match?.method).toBe('exact');
    const rects = match?.rects ?? [];
    expect(rects).toHaveLength(2);
    const [first, second] = rects;
    expect(first?.page).toBe(1);
    expect(second?.page).toBe(1);
    expect((first?.y ?? 0) < (second?.y ?? 0)).toBe(true);
  });
});
