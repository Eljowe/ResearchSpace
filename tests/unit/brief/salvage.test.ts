import { describe, expect, it } from 'vitest';
import {
  isLittleLoss,
  mergeSalvageWarnings,
  salvageBriefCandidate,
  type SalvageReport,
} from '../../../src/lib/brief/salvage';
import {
  QUOTE_MAX_CHARS,
  QUOTE_MAX_WORDS,
  QUOTE_MIN_CHARS,
  QUOTE_MIN_WORDS,
} from '../../../src/lib/text/quoteBounds';
import type { SectionRole } from '../../../src/lib/text/sections';
import { wordCount } from '../../../src/lib/text/sentences';

/** A brief candidate shape the salvage pass can repair. */
function candidate(
  sections: readonly unknown[],
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    tldr: 'A short brief about sparse routing.',
    sections,
    terms: [],
    openQuestions: [],
    ...overrides,
  };
}

function section(sectionId: string, claims: readonly unknown[]): Record<string, unknown> {
  return { sectionId, summary: 'A section summary.', claims };
}

function claim(id: string, quote: string, kind = 'method'): Record<string, unknown> {
  return { id, text: 'A claim about the method.', kind, quotes: [{ text: quote }] };
}

function report(overrides: Partial<SalvageReport> = {}): SalvageReport {
  return {
    inputClaims: 10,
    keptClaims: 10,
    retaggedClaims: 0,
    droppedSections: 0,
    droppedClaims: 0,
    widenedQuotes: 0,
    trimmedQuotes: 0,
    droppedQuotes: 0,
    droppedItems: 0,
    cappedProse: 0,
    changed: false,
    warnings: [],
    sections: [],
    ...overrides,
  };
}

/** The user report: 28 sections, four- to five-word quotes in the last two. */
const USER_GROUNDING = Array.from({ length: 28 }, (_, index) => {
  const number = index + 1;
  if (number === 26) {
    return 'Section 26 uses sparse routing with a top two policy on every token.';
  }
  if (number === 27) {
    return 'Section 27 reports that routing improves accuracy by three points on average.';
  }
  return `Section ${number} describes the method and the evaluation protocol in detail.`;
}).join('\n');

function userSections(): Record<string, unknown>[] {
  return Array.from({ length: 28 }, (_, index) => {
    const number = index + 1;
    const quote =
      number === 26
        ? 'with a top two policy'
        : number === 27
          ? 'routing improves accuracy by three'
          : `Section ${number} describes the method and the evaluation protocol in detail.`;
    return section(`s${number}`, [claim(`c${number}`, quote)]);
  });
}

const USER_SECTION_IDS = Array.from({ length: 28 }, (_, index) => `s${index + 1}`);

function expectInBounds(quote: string): void {
  const words = wordCount(quote);
  expect(words).toBeGreaterThanOrEqual(QUOTE_MIN_WORDS);
  expect(words).toBeLessThanOrEqual(QUOTE_MAX_WORDS);
  expect(quote.length).toBeGreaterThanOrEqual(QUOTE_MIN_CHARS);
  expect(quote.length).toBeLessThanOrEqual(QUOTE_MAX_CHARS);
}

describe('salvageBriefCandidate', () => {
  it('keeps all 28 sections when two of them quote four or five words', () => {
    // BL-BRIEF-10 user report: the brief was thrown away because sections 26
    // and 27 quoted a short phrase. Widening them must save the other 26 too.
    const result = salvageBriefCandidate(candidate(userSections()), {
      sectionIds: USER_SECTION_IDS,
      groundingText: USER_GROUNDING,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const { brief, report: salvage } = result.value;

    expect(brief.sections).toHaveLength(28);
    expect(brief.sections.map((entry) => entry.sectionId)).toEqual(USER_SECTION_IDS);
    expect(salvage.widenedQuotes).toBe(2);
    expect(salvage.droppedClaims).toBe(0);
    expect(salvage.droppedSections).toBe(0);
    expect(isLittleLoss(salvage)).toBe(true);

    for (const entry of brief.sections) {
      for (const entryClaim of entry.claims) {
        expect(entryClaim.quotes.length).toBeGreaterThan(0);
        for (const quote of entryClaim.quotes) {
          expectInBounds(quote.text);
          expect(USER_GROUNDING.includes(quote.text)).toBe(true);
        }
      }
    }

    // The widened sections still name the section they repaired, counts only.
    expect(salvage.warnings).toContain('Section s26: 1 short quote widened.');
    expect(salvage.warnings).toContain('Section s27: 1 short quote widened.');
    expect(brief.warnings).toEqual(salvage.warnings);
  });

  it('drops a short quote that does not occur in the grounding text', () => {
    const result = salvageBriefCandidate(
      candidate([section('s1', [claim('c1', 'routing is very fast')])]),
      { sectionIds: ['s1'], groundingText: 'Sparse routing with a top two policy on every token.' },
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const { brief, report: salvage } = result.value;

    expect(brief.sections).toHaveLength(1);
    expect(brief.sections[0]?.claims).toEqual([]);
    expect(salvage.droppedQuotes).toBe(1);
    expect(salvage.droppedClaims).toBe(1);
    expect(salvage.warnings).toContain('Section s1: 1 claim dropped; 1 quote dropped.');
  });

  it('widens a short quote across curly quotes and a hyphenated line break', () => {
    const grounding = 'The \u201Csparse routing\u201D top-\ntwo policy is used on every token.';
    const result = salvageBriefCandidate(
      candidate([
        section('s1', [claim('c1', '"sparse routing"'), claim('c2', 'top-\ntwo policy')]),
      ]),
      { sectionIds: ['s1'], groundingText: grounding },
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const { brief, report: salvage } = result.value;
    const kept = brief.sections[0]?.claims.flatMap((entry) => entry.quotes) ?? [];

    expect(kept).toHaveLength(2);
    expect(salvage.widenedQuotes).toBe(2);
    expect(salvage.droppedQuotes).toBe(0);
    for (const quote of kept) {
      expect(quote.text).toBe(grounding);
      expect(grounding.includes(quote.text)).toBe(true);
      expectInBounds(quote.text);
    }
  });

  it('drops an unknown section and a duplicate claim but keeps the rest', () => {
    const result = salvageBriefCandidate(
      candidate([
        section('s1', [
          claim('c1', 'Sparse routing with a top two policy'),
          claim('c1', 'A duplicate claim id is removed here too'),
        ]),
        section('s9', [claim('c9', 'An unknown section is removed here')]),
        section('s1', [claim('c2', 'A duplicate section is removed here')]),
      ]),
      { sectionIds: ['s1', 's2'] },
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const { brief, report: salvage } = result.value;

    expect(brief.sections.map((entry) => entry.sectionId)).toEqual(['s1']);
    expect(brief.sections[0]?.claims.map((entry) => entry.id)).toEqual(['c1']);
    expect(salvage.droppedSections).toBe(2);
    expect(salvage.droppedClaims).toBe(1);
    expect(salvage.warnings?.[0]).toBe('2 sections with an unknown or duplicate id were dropped.');
    expect(salvage.warnings).toContain('Section s1: 1 claim dropped.');
  });

  it('trims an over-long quote to the word limit', () => {
    const long = Array.from({ length: 70 }, (_, index) => `w${index + 1}`).join(' ');
    const result = salvageBriefCandidate(candidate([section('s1', [claim('c1', long)])]), {
      sectionIds: ['s1'],
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const { brief, report: salvage } = result.value;
    const quote = brief.sections[0]?.claims[0]?.quotes[0]?.text ?? '';

    expect(wordCount(quote)).toBe(QUOTE_MAX_WORDS);
    expect(quote).toBe(long.split(' ').slice(0, QUOTE_MAX_WORDS).join(' '));
    expectInBounds(quote);
    expect(salvage.trimmedQuotes).toBe(1);
    expect(salvage.droppedClaims).toBe(0);
  });

  it('keeps a claim but drops a metric whose number no quote states', () => {
    const result = salvageBriefCandidate(
      candidate([
        section('s1', [
          {
            id: 'c1',
            text: 'Sparse routing improves accuracy.',
            kind: 'result',
            metric: 'accuracy',
            value: '3.2 points',
            quotes: [{ text: 'We find that sparse routing improves accuracy on every benchmark' }],
          },
        ]),
      ]),
      {
        sectionIds: ['s1'],
        groundingText: 'We find that sparse routing improves accuracy on every benchmark.',
      },
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const { brief, report: salvage } = result.value;
    const kept = brief.sections[0]?.claims[0];

    expect(brief.sections[0]?.claims).toHaveLength(1);
    expect(kept?.quotes).toHaveLength(1);
    expect(kept?.metric).toBeUndefined();
    expect(kept?.value).toBeUndefined();
    expect(salvage.droppedItems).toBe(2);
    expect(salvage.droppedClaims).toBe(0);
    expect(salvage.warnings).toContain(
      '2 invalid tag, term, question or metric items were dropped.',
    );
  });

  it('re-tags a result with no outcome as a claim and keeps its evidence', () => {
    const grounding = 'We analysed 12 models in total across the shared benchmark suite.';
    const result = salvageBriefCandidate(
      candidate([
        section('s1', [
          {
            id: 'c1',
            text: 'The study analyses twelve models.',
            kind: 'result',
            metric: 'models',
            value: '12',
            comparison: 'prior work',
            quotes: [{ text: grounding }],
          },
        ]),
      ]),
      {
        sectionIds: ['s1'],
        groundingText: grounding,
        sectionRoles: new Map<string, SectionRole>([['s1', 'introduction']]),
      },
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const { brief, report: salvage } = result.value;
    const kept = brief.sections[0]?.claims[0];

    expect(kept?.kind).toBe('claim');
    expect(kept?.metric).toBeUndefined();
    expect(kept?.value).toBeUndefined();
    expect(kept?.comparison).toBeUndefined();
    expect(kept?.quotes).toEqual([{ text: grounding }]);
    expect(salvage.retaggedClaims).toBe(1);
    expect(salvage.droppedClaims).toBe(0);
    expect(salvage.warnings).toContain('Section s1: 1 result claim re-tagged as claim.');
    // The evidence survived, so the repair is not a loss and needs no retry.
    expect(isLittleLoss(salvage)).toBe(true);
  });
});

describe('isLittleLoss', () => {
  it.each([
    { label: 'no loss', value: report({ inputClaims: 10, keptClaims: 10 }), expected: true },
    { label: 'one of ten claims lost', value: report({ droppedClaims: 1 }), expected: true },
    {
      label: 'one of three claims lost',
      value: report({ inputClaims: 3, droppedClaims: 1 }),
      expected: true,
    },
    {
      label: 'two of three claims lost',
      value: report({ inputClaims: 3, droppedClaims: 2 }),
      expected: false,
    },
    {
      label: 'four of forty claims lost',
      value: report({ inputClaims: 40, droppedClaims: 4 }),
      expected: true,
    },
    {
      label: 'five of forty claims lost',
      value: report({ inputClaims: 40, droppedClaims: 5 }),
      expected: false,
    },
    {
      label: 'ten of one hundred claims lost',
      value: report({ inputClaims: 100, droppedClaims: 10 }),
      expected: true,
    },
    {
      label: 'eleven of one hundred claims lost',
      value: report({ inputClaims: 100, droppedClaims: 11 }),
      expected: false,
    },
    { label: 'a dropped section', value: report({ droppedSections: 1 }), expected: false },
    { label: 'no input claims', value: report({ inputClaims: 0, keptClaims: 0 }), expected: false },
    {
      label: 'quote and prose repairs only',
      value: report({ widenedQuotes: 6, trimmedQuotes: 2, droppedQuotes: 4, cappedProse: 3 }),
      expected: true,
    },
  ])('$label -> $expected', ({ value, expected }) => {
    expect(isLittleLoss(value)).toBe(expected);
  });
});

describe('mergeSalvageWarnings', () => {
  it("replaces one section's note and keeps every other line", () => {
    const merged = mergeSalvageWarnings(
      [
        'Section s1: 2 quotes dropped.',
        'Section s2: 1 claim dropped.',
        '3 invalid tag, term, question or metric items were dropped.',
      ],
      ['Section s1: 1 short quote widened.', 'Section s3: 1 claim dropped.'],
      's1',
    );

    expect(merged).toEqual([
      'Section s2: 1 claim dropped.',
      '3 invalid tag, term, question or metric items were dropped.',
      'Section s1: 1 short quote widened.',
    ]);
  });

  it('returns the existing lines when the replacement has no note for the section', () => {
    expect(mergeSalvageWarnings(['Section s2: 1 claim dropped.'], undefined, 's1')).toEqual([
      'Section s2: 1 claim dropped.',
    ]);
    expect(mergeSalvageWarnings(undefined, ['Section s1: 1 quote dropped.'], 's1')).toEqual([
      'Section s1: 1 quote dropped.',
    ]);
  });
});
