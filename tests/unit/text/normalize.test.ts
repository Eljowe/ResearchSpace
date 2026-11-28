import { describe, expect, it } from 'vitest';
import { normalize, origRangeFor } from '../../../src/lib/text/normalize';

describe('normalize', () => {
  it('applies NFKC, including full-width characters and combining marks', () => {
    expect(normalize('\uFF21\uFF22\uFF23').norm).toBe('ABC');
    expect(normalize('cafe\u0301').norm).toBe('caf\u00E9');
    expect(normalize('cafe\u0301').norm.length).toBe(4);
  });

  it('keeps an astral code point whole before NFKC', () => {
    const result = normalize('\u{1D54F}');

    expect(result.norm).toBe('X');
    expect(result.segments).toEqual([
      { normStart: 0, normEnd: 1, origStart: 0, origEnd: 2 },
    ]);
    expect(normalize('\u{1F600}').norm).toBe('\u{1F600}');
  });

  it('expands fi/fl ligatures', () => {
    expect(normalize('The \uFB01nal \uFB02ow').norm).toBe('The final flow');
  });

  it('removes soft hyphens without a following newline', () => {
    expect(normalize('atten\u00ADtion').norm).toBe('attention');
  });

  it('joins a word hyphenated across a line break', () => {
    expect(normalize('atten-\ntion matters').norm).toBe('attention matters');
  });

  it('collapses and trims whitespace', () => {
    const result = normalize('  a \n\t b  ');

    expect(result.norm).toBe('a b');
    expect(origRangeFor({ start: 0, end: 1 }, result.segments)).toEqual({ start: 2, end: 3 });
    expect(origRangeFor({ start: 1, end: 2 }, result.segments)).toEqual({ start: 3, end: 7 });
    expect(origRangeFor({ start: 2, end: 3 }, result.segments)).toEqual({ start: 7, end: 8 });
  });

  it('unifies curly quotes', () => {
    expect(normalize('\u201CAttention\u201D it\u2019s \uFB01ne\u2026').norm).toBe(
      '"Attention" it\'s fine...',
    );
  });

  it('unifies dashes', () => {
    expect(normalize('\u2013 \u2014 \u2212').norm).toBe('- - -');
  });

  it('trims leading and trailing whitespace', () => {
    const result = normalize('   padded   ');

    expect(result.norm).toBe('padded');
    expect(result.segments.length).toBeGreaterThan(0);
  });

  it('handles the empty string', () => {
    const result = normalize('');

    expect(result.norm).toBe('');
    expect(result.segments).toEqual([]);
    expect(origRangeFor({ start: 0, end: 0 }, result.segments)).toEqual({ start: 0, end: 0 });
  });
});

describe('origRangeFor', () => {
  it('maps an astral compatibility form back to both original units', () => {
    const { norm, segments } = normalize('a \u{1D54F} b');

    expect(norm).toBe('a X b');
    const start = norm.indexOf('X');
    expect(origRangeFor({ start, end: start + 1 }, segments)).toEqual({ start: 2, end: 4 });
  });

  it('maps an expanded ligature without splitting it', () => {
    const { norm, segments } = normalize('The \uFB01nal \uFB02ow');

    // "final" spans the ligature plus the following letters.
    const start = norm.indexOf('final');
    expect(origRangeFor({ start, end: start + 'final'.length }, segments)).toEqual({
      start: 4,
      end: 8,
    });

    // A range covering only the "f" still returns the whole original ligature.
    const fiStart = norm.indexOf('fi');
    expect(origRangeFor({ start: fiStart, end: fiStart + 1 }, segments)).toEqual({
      start: 4,
      end: 5,
    });
  });

  it('maps a hyphen-rejoined word across the removed hyphen and newline', () => {
    const { norm, segments } = normalize('atten-\ntion matters');

    expect(norm).toBe('attention matters');
    expect(origRangeFor({ start: 0, end: 'attention'.length }, segments)).toEqual({
      start: 0,
      end: 11,
    });
  });
});
