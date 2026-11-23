/**
 * Prompt-size budget (TASKS M2-22).
 *
 * The allocation is deterministic and integer: sections keep their length when
 * everything fits, otherwise the floors are reserved and the remaining
 * characters are shared, with the integer remainder handed out in input order.
 */

import { describe, expect, it } from 'vitest';
import {
  CHARS_PER_TOKEN,
  DEFAULT_TOTAL_CHAR_BUDGET,
  PROMPT_OVERHEAD_TOKENS,
  SECTION_CHAR_FLOOR,
  allocateSectionChars,
  estimateTokens,
  totalCharBudget,
} from '../../../src/lib/brief/promptBudget';

function allocationOf(
  result: ReturnType<typeof allocateSectionChars>,
): ReadonlyMap<string, number> {
  if (!result.ok) throw new Error(`expected an allocation, got ${result.error.kind}`);
  return result.value;
}

describe('estimateTokens', () => {
  it.each([
    { text: '', expected: 0 },
    { text: 'abcd', expected: 1 },
    { text: 'abcde', expected: 2 },
    { text: 'a'.repeat(4_001), expected: 1_001 },
  ])('estimates $text as $expected tokens', ({ text, expected }) => {
    expect(estimateTokens(text)).toBe(expected);
  });

  it('uses four characters per token', () => {
    expect(CHARS_PER_TOKEN).toBe(4);
  });
});

describe('totalCharBudget', () => {
  it('uses the default when the context window is unknown', () => {
    expect(totalCharBudget({ maxOutputTokens: 12_000 })).toBe(DEFAULT_TOTAL_CHAR_BUDGET);
    expect(DEFAULT_TOTAL_CHAR_BUDGET).toBe(96_000);
  });

  it('derives a smaller budget from a small context window', () => {
    const contextTokens = 20_000;
    const maxOutputTokens = 2_500;

    expect(totalCharBudget({ contextTokens, maxOutputTokens })).toBe(
      (contextTokens - maxOutputTokens - PROMPT_OVERHEAD_TOKENS) * CHARS_PER_TOKEN,
    );
  });

  it('never exceeds the shared default', () => {
    expect(totalCharBudget({ contextTokens: 1_000_000, maxOutputTokens: 12_000 })).toBe(
      DEFAULT_TOTAL_CHAR_BUDGET,
    );
  });

  it('returns zero rather than a negative budget', () => {
    expect(totalCharBudget({ contextTokens: 1_000, maxOutputTokens: 12_000 })).toBe(0);
  });

  it('keeps the budget an integer', () => {
    const budget = totalCharBudget({ contextTokens: 9_003, maxOutputTokens: 1_000 });
    expect(Number.isInteger(budget)).toBe(true);
  });
});

describe('allocateSectionChars', () => {
  it('returns an empty map for no sections', () => {
    expect([...allocationOf(allocateSectionChars([], 1_000))]).toEqual([]);
  });

  it.each<{
    label: string;
    sections: readonly { id: string; length: number }[];
    budget: number;
    expected: ReadonlyMap<string, number>;
  }>([
    {
      label: 'everything fits unchanged',
      sections: [
        { id: 's1', length: 4_000 },
        { id: 's2', length: 1_000 },
      ],
      budget: 20_000,
      expected: new Map([
        ['s1', 4_000],
        ['s2', 1_000],
      ]),
    },
    {
      label: 'the exact boundary still fits',
      sections: [
        { id: 's1', length: 5_000 },
        { id: 's2', length: 7_000 },
      ],
      budget: 12_000,
      expected: new Map([
        ['s1', 5_000],
        ['s2', 7_000],
      ]),
    },
    {
      label: 'sections at the ceiling keep exactly the ceiling',
      sections: Array.from({ length: 8 }, (_, index) => ({
        id: `s${index + 1}`,
        length: 20_000,
      })),
      budget: 96_000,
      expected: new Map(
        Array.from({ length: 8 }, (_, index) => [`s${index + 1}`, 12_000] as const),
      ),
    },
    {
      label: 'one giant section gets the ceiling and small ones stay full',
      sections: [
        { id: 'small-a', length: 1_000 },
        { id: 'small-b', length: 1_000 },
        { id: 'giant', length: 100_000 },
      ],
      budget: 96_000,
      expected: new Map([
        ['small-a', 1_000],
        ['small-b', 1_000],
        ['giant', 12_000],
      ]),
    },
    {
      label: 'a zero-length section keeps zero',
      sections: [
        { id: 'empty', length: 0 },
        { id: 's1', length: 5_000 },
      ],
      budget: 5_000,
      expected: new Map([
        ['empty', 0],
        ['s1', 5_000],
      ]),
    },
  ])('$label', ({ sections, budget, expected }) => {
    const allocation = allocationOf(allocateSectionChars(sections, budget, { ceiling: 12_000 }));

    expect(allocation).toEqual(expected);
    for (const section of sections) {
      expect(allocation.get(section.id) ?? 0).toBeLessThanOrEqual(section.length);
    }
  });

  it('shares a too-small budget without going below the floor', () => {
    const sections = Array.from({ length: 20 }, (_, index) => ({
      id: `s${index + 1}`,
      length: 15_000,
    }));

    const allocation = allocationOf(allocateSectionChars(sections, 96_000, { ceiling: 12_000 }));
    const values = sections.map((section) => allocation.get(section.id) ?? 0);

    expect(values.every((value) => value >= SECTION_CHAR_FLOOR)).toBe(true);
    expect(values.every((value) => value <= 12_000)).toBe(true);
    expect(values.reduce((sum, value) => sum + value, 0)).toBe(96_000);
  });

  it('reports the shortfall when the floors alone exceed the budget', () => {
    const sections = Array.from({ length: 3 }, (_, index) => ({
      id: `s${index + 1}`,
      length: 10_000,
    }));

    const result = allocateSectionChars(sections, 5_000, { ceiling: 12_000 });

    expect(result).toEqual({
      ok: false,
      error: { kind: 'floor-shortfall', floorTotal: 6_000, budget: 5_000, sections: 3 },
    });
  });

  it('is deterministic over two runs', () => {
    const sections = [
      { id: 's1', length: 9_000 },
      { id: 's2', length: 40_000 },
      { id: 's3', length: 3_000 },
    ];

    const first = allocationOf(allocateSectionChars(sections, 12_000, { ceiling: 12_000 }));
    const second = allocationOf(allocateSectionChars(sections, 12_000, { ceiling: 12_000 }));

    expect([...first]).toEqual([...second]);
  });

  it('never allocates more than a section holds', () => {
    const sections = [
      { id: 'tiny', length: 10 },
      { id: 'floor', length: 2_500 },
      { id: 'medium', length: 9_000 },
      { id: 'huge', length: 80_000 },
    ];

    const allocation = allocationOf(allocateSectionChars(sections, 10_000, { ceiling: 12_000 }));

    for (const section of sections) {
      expect(allocation.get(section.id) ?? 0).toBeLessThanOrEqual(section.length);
    }
    expect([...allocation.values()].reduce((sum, value) => sum + value, 0)).toBe(10_000);
  });
});
