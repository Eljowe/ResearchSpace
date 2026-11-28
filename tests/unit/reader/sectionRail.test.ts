import { describe, expect, it } from 'vitest';
import type { LayoutItem } from '../../../src/lib/anchor/types';
import type { SectionNode } from '../../../src/lib/text/sections';
import {
  buildRailSections,
  currentSectionId,
  sectionGlyph,
  sectionIndent,
  sectionJumpTarget,
  sectionScrollTop,
  sectionTargetPage,
  type RailSection,
} from '../../../src/features/reader/sectionRailModel';

const SECTIONS: SectionNode[] = [
  {
    id: 's1',
    kind: 'abstract',
    role: 'abstract',
    level: 1,
    title: 'Abstract',
    charStart: 0,
    charEnd: 100,
    pageStart: 1,
    pageEnd: 1,
    parent: null,
  },
  {
    id: 's2',
    kind: 'heading',
    role: 'introduction',
    level: 1,
    title: '1 Introduction',
    charStart: 100,
    charEnd: 300,
    pageStart: 2,
    pageEnd: 3,
    parent: null,
  },
  {
    id: 's3',
    kind: 'heading',
    role: 'body',
    level: 2,
    title: '1.1 Scope',
    charStart: 150,
    charEnd: 200,
    pageStart: 2,
    pageEnd: 2,
    parent: 's2',
  },
  {
    id: 's4',
    kind: 'references',
    role: 'back-matter',
    level: 1,
    title: 'References',
    charStart: 300,
    charEnd: 400,
    pageStart: 5,
    pageEnd: 5,
    parent: null,
  },
];

const RAIL: RailSection[] = buildRailSections(SECTIONS);

function item(partial: Partial<LayoutItem> & { charStart: number; y: number }): LayoutItem {
  return {
    page: 2,
    x: 72,
    w: 200,
    h: 12,
    str: 'heading',
    charEnd: partial.charStart + 8,
    fontSize: 12,
    bold: true,
    ...partial,
  };
}

describe('buildRailSections', () => {
  it('maps detector nodes in order with page and range', () => {
    expect(RAIL.map((section) => section.id)).toEqual(['s1', 's2', 's3', 's4']);
    expect(RAIL.map((section) => section.title)).toEqual([
      'Abstract',
      '1 Introduction',
      '1.1 Scope',
      'References',
    ]);
    expect(RAIL[1]).toMatchObject({ page: 2, level: 1, charStart: 100, charEnd: 300 });
    expect(RAIL[2]).toMatchObject({ page: 2, level: 2, pageEnd: 2 });
  });

  it('returns an empty list for no sections', () => {
    expect(buildRailSections([])).toEqual([]);
  });
});

describe('sectionGlyph', () => {
  it('gives every kind a distinct text glyph', () => {
    expect(sectionGlyph('abstract')).toBe('A');
    expect(sectionGlyph('heading')).toBe('§');
    expect(sectionGlyph('references')).toBe('R');
    expect(sectionGlyph('acknowledgments')).toBe('✓');
    expect(sectionGlyph('annex')).toBe('+');
  });
});

describe('sectionIndent', () => {
  it.each([
    [1, 0],
    [2, 12],
    [3, 24],
    [0, 0],
    [Number.NaN, 0],
  ])('level %s -> %s px', (level, expected) => {
    expect(sectionIndent(level)).toBe(expected);
  });
});

describe('currentSectionId', () => {
  it('selects the section containing the page, preferring the nested one', () => {
    expect(currentSectionId(RAIL, 1)).toBe('s1');
    expect(currentSectionId(RAIL, 2)).toBe('s3');
    expect(currentSectionId(RAIL, 3)).toBe('s2');
    expect(currentSectionId(RAIL, 5)).toBe('s4');
  });

  it('returns null before the first section and for empty input', () => {
    expect(currentSectionId(RAIL, 0)).toBeNull();
    expect(currentSectionId([], 3)).toBeNull();
    expect(currentSectionId(RAIL, Number.NaN)).toBeNull();
  });
});

describe('section targets', () => {
  it('targets the section start page', () => {
    expect(sectionTargetPage(RAIL[3] as RailSection)).toBe(5);
  });

  it('maps the start page to a scroll offset', () => {
    expect(sectionScrollTop(RAIL[1] as RailSection, [0, 812, 1624])).toBe(812);
    expect(sectionScrollTop(RAIL[3] as RailSection, [])).toBe(0);
  });

  it('finds the first item at or after the section start on its page', () => {
    const items = [item({ charStart: 100, y: 100 }), item({ charStart: 150, y: 500 })];
    expect(sectionJumpTarget(RAIL[1] as RailSection, items, [800, 800])).toEqual({
      page: 2,
      yFraction: 0.125,
    });
    expect(sectionJumpTarget(RAIL[2] as RailSection, items, [800, 800])).toEqual({
      page: 2,
      yFraction: 0.625,
    });
  });

  it('falls back to the first item or the page top', () => {
    const first = item({ charStart: 10, y: 80 });
    expect(sectionJumpTarget(RAIL[1] as RailSection, [first], [800, 800])).toEqual({
      page: 2,
      yFraction: 0.1,
    });
    expect(sectionJumpTarget(RAIL[1] as RailSection, [], [800, 800])).toEqual({
      page: 2,
      yFraction: 0,
    });
    expect(sectionJumpTarget(RAIL[1] as RailSection, [first], [0, 0])).toEqual({
      page: 2,
      yFraction: 0,
    });
  });
});
