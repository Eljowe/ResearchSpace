import { describe, expect, it } from 'vitest';
import { distance, similarity } from '../../../src/lib/anchor/levenshtein';

/** Reference implementation without a band, to check the banded one. */
function naiveDistance(a: string, b: string): number {
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i += 1) {
    const current: number[] = [i];
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      current.push(
        Math.min((previous[j] ?? 0) + 1, (current[j - 1] ?? 0) + 1, (previous[j - 1] ?? 0) + cost),
      );
    }
    previous = current;
  }
  return previous[b.length] ?? 0;
}

const PAIRS: ReadonlyArray<readonly [string, string]> = [
  ['', ''],
  ['', 'abc'],
  ['abc', ''],
  ['kitten', 'sitting'],
  ['flaw', 'lawn'],
  ['attention', 'attension'],
  ['book', 'back'],
  ['the quick brown fox', 'the quick brown fox'],
  ['a'.repeat(40), 'b'.repeat(40)],
  ['normalise', 'normalize'],
];

describe('distance', () => {
  it('matches a naive dynamic programme on a table of pairs', () => {
    for (const [a, b] of PAIRS) {
      expect(distance(a, b), `${a} -> ${b}`).toBe(naiveDistance(a, b));
      expect(distance(b, a), `${b} -> ${a}`).toBe(naiveDistance(a, b));
    }
  });

  it('is zero for identical strings', () => {
    expect(distance('', '')).toBe(0);
    expect(distance('attention', 'attention')).toBe(0);
    expect(distance('attention', 'attention', 0)).toBe(0);
  });

  it('returns maxDistance + 1 when the band cannot reach the target', () => {
    expect(distance('kitten', 'sitting', 0)).toBe(1);
    expect(distance('kitten', 'sitting', 2)).toBe(3);
    expect(distance('kitten', 'sitting', 3)).toBe(3);
    expect(distance('a'.repeat(40), 'b'.repeat(40), 5)).toBe(6);
    expect(distance('abc', 'xyz', 1)).toBe(2);
  });

  it('reports length differences past the budget immediately', () => {
    expect(distance('short', 'much longer string', 2)).toBe(3);
  });
});

describe('similarity', () => {
  it('is 1 for equal strings and 0 for disjoint ones', () => {
    expect(similarity('', '')).toBe(1);
    expect(similarity('same', 'same')).toBe(1);
    expect(similarity('abc', 'xyz')).toBe(0);
  });

  it('accepts exactly 0.90 and rejects 0.89', () => {
    expect(similarity('x'.repeat(100), 'x'.repeat(90) + 'y'.repeat(10))).toBe(0.9);
    expect(similarity('x'.repeat(100), 'x'.repeat(89) + 'y'.repeat(11))).toBeCloseTo(0.89, 10);
    expect(similarity('x'.repeat(100), 'x'.repeat(89) + 'y'.repeat(11))).toBeLessThan(0.9);
  });
});
