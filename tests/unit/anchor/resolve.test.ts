import { describe, expect, it } from 'vitest';
import { normalize } from '../../../src/lib/text/normalize';
import { levenshtein, resolveQuote } from '../../../src/lib/anchor/resolve';

const DOC =
  'Transformers changed natural language processing. Attention is all you need. ' +
  'The model attends to every token in the sequence.';

function docText(): string {
  return normalize(DOC).norm;
}

describe('resolveQuote exact matching', () => {
  it('finds a verbatim quote', () => {
    const resolved = resolveQuote(DOC, 'Attention is all you need.');

    expect(resolved).not.toBeNull();
    expect(resolved?.method).toBe('exact');
    expect(resolved?.confidence).toBe(1);
    expect(docText().slice(resolved?.start ?? 0, resolved?.end ?? 0)).toBe(
      'Attention is all you need.',
    );
  });

  it('finds a quote whose word is hyphenated across a line break', () => {
    const doc = 'We pay atten-\ntion to the details of the model.';
    const resolved = resolveQuote(doc, 'attention to the details');

    expect(resolved?.method).toBe('exact');
    expect(resolved?.text).toBe('attention to the details');
  });

  it('finds a quote written with ligatures in the source', () => {
    const doc = 'The \uFB01nal \uFB02ow is stable across seeds.';
    const resolved = resolveQuote(doc, 'final flow is stable');

    expect(resolved?.method).toBe('exact');
    expect(resolved?.start).toBeGreaterThanOrEqual(0);
  });

  it('uses the page hint to choose between repeated exact matches', () => {
    const doc = 'alpha beta gamma. alpha beta gamma.';
    const pageAt = (offset: number): number => (offset < 18 ? 1 : 2);
    const withoutHint = resolveQuote(doc, 'alpha beta gamma.');
    const withHint = resolveQuote(doc, 'alpha beta gamma.', { pageHint: 2, pageAt });

    expect(withoutHint?.start).toBe(0);
    expect(withHint?.start).toBe(18);
  });

  it('never lets the page hint reject a real match', () => {
    const resolved = resolveQuote(DOC, 'Attention is all you need.', {
      pageHint: 9,
      pageAt: () => 1,
    });

    expect(resolved?.method).toBe('exact');
  });
});

describe('resolveQuote fuzzy matching', () => {
  it('accepts a quote with one dropped word', () => {
    const doc =
      'We propose a new architecture called the sparse mixture transformer which routes each token ' +
      'to a small number of experts and improves efficiency across benchmarks.';
    const quote =
      'We propose a new architecture called the mixture transformer which routes each token to a ' +
      'small number of experts and improves efficiency across benchmarks.';

    const resolved = resolveQuote(doc, quote);

    expect(resolved).not.toBeNull();
    expect(resolved?.method).toBe('fuzzy');
    expect(resolved?.confidence).toBeGreaterThanOrEqual(0.9);
    expect(resolved?.confidence).toBeLessThan(1);
  });

  it('uses the page hint as a tiebreak between near-identical paragraphs', () => {
    const paragraphA =
      'We use eight attention heads. The encoder stack repeats the same block six times and the ' +
      'decoder mirrors it.';
    const paragraphB =
      'We use sixteen attention heads. The encoder stack repeats the same block six times and the ' +
      'decoder mirrors it.';
    const doc = `${paragraphA}\n\n${paragraphB}`;
    const quote = 'The encoder stack repeats the block six times and the decoder mirrors it.';
    const secondStart = normalize(doc).norm.indexOf(
      'The encoder stack',
      normalize(paragraphA).norm.length,
    );
    const pageAt = (offset: number): number => (offset < secondStart ? 1 : 2);

    expect(secondStart).toBeGreaterThan(0);
    const resolved = resolveQuote(doc, quote, { pageHint: 2, pageAt });

    expect(resolved).not.toBeNull();
    expect(resolved?.method).toBe('fuzzy');
    expect(resolved?.start).toBeGreaterThanOrEqual(secondStart);
    expect(resolved?.text).toContain('same block six times');
  });

  it('returns null for a quote that does not exist', () => {
    const resolved = resolveQuote(DOC, 'quantum entanglement in biological systems');

    expect(resolved).toBeNull();
  });
});

describe('levenshtein', () => {
  it('computes distance and honours the cutoff', () => {
    expect(levenshtein('kitten', 'sitting')).toBe(3);
    expect(levenshtein('same', 'same', 0)).toBe(0);
    expect(levenshtein('a'.repeat(40), 'b'.repeat(40), 5)).toBe(6);
  });
});
