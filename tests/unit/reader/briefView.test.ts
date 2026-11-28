import { describe, expect, it } from 'vitest';
import type { Brief, BriefOverview, Claim, ClaimKind } from '../../../src/lib/brief/schema';
import { createMockProvider } from '../../../src/services/llm/mock';
import {
  BRIEF_KIND_FILTERS,
  briefPaperDetailsChanged,
  briefSkippedNotice,
  briefTruncationNotice,
  claimQuantities,
  emptyFilterMessage,
  filterSections,
  isMockBrief,
  kindCounts,
  overviewFields,
  perSectionActionLabel,
  studyTypeLabel,
  tagChips,
} from '../../../src/features/reader/briefView';

function makeClaim(id: string, kind: ClaimKind, extras: Partial<Claim> = {}): Claim {
  return {
    id,
    text: `Claim ${id}.`,
    kind,
    quotes: [{ text: `A quoted sentence for ${id} that satisfies the bounds.` }],
    ...extras,
  };
}

function makeBrief(
  sections: readonly { id: string; claims: Claim[] }[],
  extra: { overview?: BriefOverview; tags?: string[] } = {},
): Brief {
  return {
    tldr: 'Fixture brief.',
    sections: sections.map((section) => ({
      sectionId: section.id,
      summary: `Summary for ${section.id}.`,
      claims: section.claims,
    })),
    terms: [],
    openQuestions: [],
    truncation: [],
    ...extra,
  };
}

describe('BRIEF_KIND_FILTERS', () => {
  it('offers All, then the four claim kinds', () => {
    expect(BRIEF_KIND_FILTERS).toEqual([
      { id: 'all', label: 'All' },
      { id: 'result', label: 'Results' },
      { id: 'method', label: 'Methods' },
      { id: 'claim', label: 'Claims' },
      { id: 'limitation', label: 'Limitations' },
    ]);
  });
});

describe('kindCounts', () => {
  it('counts every claim kind across all sections', () => {
    const brief = makeBrief([
      {
        id: 's1',
        claims: [makeClaim('a', 'result'), makeClaim('b', 'result'), makeClaim('c', 'method')],
      },
      { id: 's2', claims: [makeClaim('d', 'claim'), makeClaim('e', 'limitation')] },
    ]);

    expect(kindCounts(brief)).toEqual({ all: 5, result: 2, method: 1, claim: 1, limitation: 1 });
  });

  it('reports zeros for a brief without claims', () => {
    expect(kindCounts(makeBrief([{ id: 's1', claims: [] }]))).toEqual({
      all: 0,
      result: 0,
      method: 0,
      claim: 0,
      limitation: 0,
    });
  });

  it('keeps all equal to the sum of the four kinds', () => {
    const counts = kindCounts(
      makeBrief([
        { id: 's1', claims: [makeClaim('a', 'result'), makeClaim('b', 'method')] },
        { id: 's2', claims: [makeClaim('c', 'claim'), makeClaim('d', 'limitation')] },
      ]),
    );

    expect(counts.all).toBe(counts.result + counts.method + counts.claim + counts.limitation);
  });
});

describe('filterSections', () => {
  const brief = makeBrief([
    {
      id: 's1',
      claims: [makeClaim('a', 'result'), makeClaim('b', 'method'), makeClaim('c', 'result')],
    },
    { id: 's2', claims: [makeClaim('d', 'claim')] },
  ]);

  it('keeps every section and claim for the all filter', () => {
    const sections = filterSections(brief, 'all');

    expect(sections.map((section) => section.sectionId)).toEqual(['s1', 's2']);
    expect(sections[0]?.claims.map((claim) => claim.id)).toEqual(['a', 'b', 'c']);
    expect(sections[1]?.claims.map((claim) => claim.id)).toEqual(['d']);
    expect(sections[1]?.summary).toBe('Summary for s2.');
  });

  it('narrows claims to one kind and drops sections without a match', () => {
    const sections = filterSections(brief, 'result');

    expect(sections).toHaveLength(1);
    expect(sections[0]?.sectionId).toBe('s1');
    expect(sections[0]?.claims.map((claim) => claim.id)).toEqual(['a', 'c']);
    expect(sections[0]?.summary).toBe('Summary for s1.');
  });

  it('returns the matching section for another kind', () => {
    const sections = filterSections(brief, 'claim');

    expect(sections.map((section) => section.sectionId)).toEqual(['s2']);
    expect(sections[0]?.claims.map((claim) => claim.id)).toEqual(['d']);
  });

  it('returns nothing when no claim has the kind', () => {
    expect(filterSections(brief, 'limitation')).toEqual([]);
  });

  it('does not mutate the brief it filters', () => {
    filterSections(brief, 'result');

    expect(brief.sections[0]?.claims.map((claim) => claim.id)).toEqual(['a', 'b', 'c']);
    expect(brief.sections).toHaveLength(2);
  });

  it('keeps a claim-free section and its summary under the all filter', () => {
    const withEmpty = makeBrief([
      { id: 's1', claims: [makeClaim('a', 'result')] },
      { id: 's2', claims: [] },
    ]);

    const sections = filterSections(withEmpty, 'all');

    expect(sections.map((section) => section.sectionId)).toEqual(['s1', 's2']);
    expect(sections[1]?.claims).toEqual([]);
    expect(sections[1]?.summary).toBe('Summary for s2.');
  });

  it('drops a claim-free section under a specific kind filter', () => {
    const withEmpty = makeBrief([
      { id: 's1', claims: [makeClaim('a', 'result')] },
      { id: 's2', claims: [] },
    ]);

    expect(filterSections(withEmpty, 'result').map((section) => section.sectionId)).toEqual(['s1']);
  });

  it('leaves a brief@3 brief without overview or tags filterable', () => {
    const legacy = makeBrief([{ id: 's1', claims: [makeClaim('a', 'result')] }]);

    expect(filterSections(legacy, 'all')).toHaveLength(1);
    expect(filterSections(legacy, 'result')).toHaveLength(1);
  });
});

describe('overviewFields', () => {
  const full: BriefOverview = {
    contribution: 'We present a routing system for sparse models.',
    researchQuestion: 'Can routing improve efficiency at equal quality?',
    studyType: 'system',
    dataAndSetting: 'Twelve benchmark tasks on one workstation.',
  };

  it('returns an empty list for a brief without an overview', () => {
    expect(overviewFields(makeBrief([{ id: 's1', claims: [] }]))).toEqual([]);
  });

  it('returns every present field in display order', () => {
    const brief = makeBrief([{ id: 's1', claims: [] }], { overview: full });

    expect(overviewFields(brief)).toEqual([
      {
        key: 'contribution',
        label: 'Contribution',
        value: 'We present a routing system for sparse models.',
      },
      {
        key: 'researchQuestion',
        label: 'Research question',
        value: 'Can routing improve efficiency at equal quality?',
      },
      { key: 'studyType', label: 'Study type', value: 'System or artifact' },
      {
        key: 'dataAndSetting',
        label: 'Data and setting',
        value: 'Twelve benchmark tasks on one workstation.',
      },
    ]);
  });

  it('omits null optional fields and trims the contribution', () => {
    const brief = makeBrief([{ id: 's1', claims: [] }], {
      overview: {
        contribution: '  One contribution only.  ',
        researchQuestion: null,
        dataAndSetting: null,
      },
    });

    expect(overviewFields(brief)).toEqual([
      { key: 'contribution', label: 'Contribution', value: 'One contribution only.' },
    ]);
  });

  it('omits a blank contribution and keeps a study type only', () => {
    const brief = makeBrief([{ id: 's1', claims: [] }], {
      overview: { contribution: '   ', studyType: 'dataset' },
    });

    expect(overviewFields(brief)).toEqual([
      { key: 'studyType', label: 'Study type', value: 'Dataset' },
    ]);
  });
});

describe('studyTypeLabel', () => {
  const cases: { type: Parameters<typeof studyTypeLabel>[0]; expected: string }[] = [
    { type: 'empirical', expected: 'Empirical study' },
    { type: 'theoretical', expected: 'Theoretical study' },
    { type: 'system', expected: 'System or artifact' },
    { type: 'dataset', expected: 'Dataset' },
    { type: 'benchmark', expected: 'Benchmark' },
    { type: 'survey', expected: 'Survey' },
    { type: 'meta-analysis', expected: 'Meta-analysis' },
    { type: 'replication', expected: 'Replication' },
    { type: 'negative-result', expected: 'Negative result' },
    { type: 'position', expected: 'Position paper' },
    { type: 'other', expected: 'Other' },
  ];

  it.each(cases)('labels $type as "$expected"', ({ type, expected }) => {
    expect(studyTypeLabel(type)).toBe(expected);
  });

  it('gives every study type a distinct label', () => {
    const labels = cases.map((entry) => studyTypeLabel(entry.type));
    expect(new Set(labels).size).toBe(cases.length);
  });
});

describe('tagChips', () => {
  it('returns nothing when the brief has no tags', () => {
    expect(tagChips(undefined)).toEqual([]);
    expect(tagChips([])).toEqual([]);
  });

  it('distinguishes study-type values from title and abstract terms', () => {
    expect(tagChips(['empirical', 'transformer', 'dataset'])).toEqual([
      { tag: 'empirical', studyType: 'empirical', label: 'Empirical study' },
      { tag: 'transformer', studyType: null, label: 'transformer' },
      { tag: 'dataset', studyType: 'dataset', label: 'Dataset' },
    ]);
  });

  it('treats a capitalised term as a term, not a study type', () => {
    expect(tagChips(['Empirical'])).toEqual([
      { tag: 'Empirical', studyType: null, label: 'Empirical' },
    ]);
  });

  it('trims chips, skips blanks and collapses case-insensitive duplicates', () => {
    expect(tagChips([' empirical ', '', 'Empirical', 'routing', 'Routing'])).toEqual([
      { tag: 'empirical', studyType: 'empirical', label: 'Empirical study' },
      { tag: 'routing', studyType: null, label: 'routing' },
    ]);
  });

  it('keeps the stored order', () => {
    expect(tagChips(['zebra', 'empirical', 'alpha']).map((chip) => chip.tag)).toEqual([
      'zebra',
      'empirical',
      'alpha',
    ]);
  });
});

describe('claimQuantities', () => {
  it('returns all three trimmed quantities', () => {
    const claim = makeClaim('a', 'result', {
      metric: ' accuracy ',
      value: ' 94.2% ',
      comparison: ' baseline of 88% ',
    });

    expect(claimQuantities(claim)).toEqual({
      metric: 'accuracy',
      value: '94.2%',
      comparison: 'baseline of 88%',
    });
  });

  it('returns empty strings for a claim without quantities', () => {
    expect(claimQuantities(makeClaim('a', 'result'))).toEqual({
      metric: '',
      value: '',
      comparison: '',
    });
  });

  it('treats a blank field as absent', () => {
    const claim = makeClaim('a', 'result', { metric: '  ', value: '12 ms', comparison: '  ' });

    expect(claimQuantities(claim)).toEqual({ metric: '', value: '12 ms', comparison: '' });
  });
});

describe('isMockBrief', () => {
  const cases: { label: string; model: string; expected: boolean }[] = [
    { label: 'matches the registry mock model id', model: 'mock', expected: true },
    {
      label: 'matches the id the provider reports',
      model: createMockProvider().id,
      expected: true,
    },
    { label: 'ignores case and surrounding space', model: '  MOCK ', expected: true },
    { label: 'rejects a hosted model', model: 'gpt-6-luna', expected: false },
    { label: 'rejects a local Ollama model', model: 'qwen3:4b', expected: false },
    { label: 'rejects an empty model', model: '   ', expected: false },
    {
      label: 'rejects a model id that merely starts with mock',
      model: 'mock-fast',
      expected: false,
    },
  ];

  it.each(cases)('$label', ({ model, expected }) => {
    expect(isMockBrief(model)).toBe(expected);
  });
});

describe('emptyFilterMessage', () => {
  const cases: {
    label: string;
    kind: Parameters<typeof emptyFilterMessage>[0];
    expected: string;
  }[] = [
    { label: 'names no claims for all', kind: 'all', expected: 'No claims in this brief.' },
    { label: 'names results', kind: 'result', expected: 'No results in this brief.' },
    { label: 'names methods', kind: 'method', expected: 'No methods in this brief.' },
    { label: 'names claims', kind: 'claim', expected: 'No claims in this brief.' },
    { label: 'names limitations', kind: 'limitation', expected: 'No limitations in this brief.' },
  ];

  it.each(cases)('$label', ({ kind, expected }) => {
    expect(emptyFilterMessage(kind)).toBe(expected);
  });
});

describe('briefTruncationNotice', () => {
  const base = makeBrief([
    { id: 's1', claims: [] },
    { id: 's2', claims: [] },
    { id: 's3', claims: [] },
    { id: 's4', claims: [] },
  ]);

  it('renders nothing when no section was cut', () => {
    expect(briefTruncationNotice(base, { s1: 'Introduction' })).toEqual({
      count: 0,
      line: '',
      names: [],
    });
  });

  it('names one cut section with its detected heading and both counts', () => {
    const brief: Brief = {
      ...base,
      truncation: [{ sectionId: 's2', charsSent: 12_000, charsTotal: 30_000 }],
    };

    const notice = briefTruncationNotice(brief, { s2: 'Methods' });

    expect(notice.count).toBe(1);
    expect(notice.line).toContain('Methods');
    expect(notice.line).toContain('12000');
    expect(notice.line).toContain('30000');
  });

  it('counts several cut sections and keeps three names', () => {
    const brief: Brief = {
      ...base,
      truncation: [
        { sectionId: 's1', charsSent: 1, charsTotal: 2 },
        { sectionId: 's2', charsSent: 1, charsTotal: 2 },
        { sectionId: 's3', charsSent: 1, charsTotal: 2 },
        { sectionId: 's4', charsSent: 1, charsTotal: 2 },
      ],
    };

    const notice = briefTruncationNotice(brief, {
      s1: 'Introduction',
      s2: 'Methods',
      s3: 'Results',
      s4: 'Discussion',
    });

    expect(notice.count).toBe(4);
    expect(notice.line).toContain('4 sections were cut');
    expect(notice.line).toContain('and 1 more');
  });

  it('falls back to the section order label when no heading is known', () => {
    const brief: Brief = {
      ...base,
      truncation: [{ sectionId: 's2', charsSent: 100, charsTotal: 200 }],
    };

    expect(briefTruncationNotice(brief).line).toBe(
      'Section 2 was cut: 100 of 200 characters sent.',
    );
  });
});

describe('briefSkippedNotice', () => {
  const base = makeBrief([
    { id: 's1', claims: [] },
    { id: 's2', claims: [] },
  ]);

  it('renders nothing when no section was dropped', () => {
    expect(briefSkippedNotice(base, { s1: 'Introduction' })).toEqual({
      count: 0,
      line: '',
      names: [],
    });
  });

  it('names one dropped section with its detected heading', () => {
    const brief: Brief = {
      ...base,
      skipped: [{ sectionId: 's2', code: 'E_BRIEF_SCHEMA' }],
    };

    expect(briefSkippedNotice(brief, { s2: 'Methods' })).toEqual({
      count: 1,
      line: 'Methods could not be summarised; this brief has no claims from it.',
      names: ['Methods'],
    });
  });

  it('counts several dropped sections and keeps three names', () => {
    const brief: Brief = {
      ...base,
      skipped: [
        { sectionId: 's1', code: 'E_BRIEF_SCHEMA' },
        { sectionId: 's2', code: 'E_BRIEF_QUOTE' },
        { sectionId: 's3', code: 'E_BRIEF_SCHEMA' },
        { sectionId: 's4', code: 'E_BRIEF_SCHEMA' },
      ],
    };

    const notice = briefSkippedNotice(brief, {
      s1: 'Introduction',
      s2: 'Methods',
      s3: 'Results',
      s4: 'Discussion',
    });

    expect(notice.count).toBe(4);
    expect(notice.line).toBe(
      '4 sections could not be summarised: Introduction, Methods, Results and 1 more.',
    );
  });

  it('falls back to the section order label when no heading is known', () => {
    const brief: Brief = {
      ...base,
      skipped: [{ sectionId: 's9', code: 'E_BRIEF_SCHEMA' }],
    };

    expect(briefSkippedNotice(brief).line).toBe(
      'Section 1 could not be summarised; this brief has no claims from it.',
    );
  });
});

describe('perSectionActionLabel', () => {
  it.each([
    {
      name: 'a brief with no skips',
      sections: ['s1', 's2', 's3'],
      skipped: [],
      calls: 4,
    },
    {
      name: 'a brief with skips',
      sections: ['s1', 's2', 's3', 's4', 's5', 's6'],
      skipped: ['s7', 's8'],
      calls: 9,
    },
    {
      name: 'a single section',
      sections: ['s1'],
      skipped: [],
      calls: 2,
    },
    {
      name: 'a brief with no sections',
      sections: [],
      skipped: [],
      calls: 2,
    },
  ])('names the call count for $name', ({ sections, skipped, calls }) => {
    const brief = makeBrief(sections.map((id) => ({ id, claims: [] })));
    const withSkipped: Brief =
      skipped.length === 0
        ? brief
        : {
            ...brief,
            skipped: skipped.map((sectionId) => ({ sectionId, code: 'E_BRIEF_SCHEMA' })),
          };

    expect(perSectionActionLabel(withSkipped)).toEqual({
      calls,
      label: `Brief section by section (${calls} calls)`,
    });
  });
});

describe('briefPaperDetailsChanged', () => {
  it.each([
    { name: 'the same fingerprint', stored: 'abc', current: 'abc', changed: false },
    { name: 'a different fingerprint', stored: 'abc', current: 'def', changed: true },
    { name: 'no stored fingerprint', stored: undefined, current: 'def', changed: false },
    { name: 'an empty stored fingerprint', stored: '', current: 'def', changed: false },
    { name: 'no current fingerprint', stored: 'abc', current: null, changed: false },
    { name: 'an empty current fingerprint', stored: 'abc', current: '', changed: false },
    { name: 'neither fingerprint', stored: undefined, current: undefined, changed: false },
  ])('reports $changed for $name', ({ stored, current, changed }) => {
    const brief: Pick<Brief, 'paperFingerprint'> =
      stored === undefined ? {} : { paperFingerprint: stored };

    expect(briefPaperDetailsChanged(brief, current)).toBe(changed);
  });
});
