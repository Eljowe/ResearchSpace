import { describe, expect, it } from 'vitest';
import type { LayoutItem } from '../../../src/lib/anchor/types';
import { normalize } from '../../../src/lib/text/normalize';
import {
  SectionInputError,
  detectSections,
  type DetectSectionsInput,
  type SectionNode,
} from '../../../src/lib/text/sections';
import noHeadings from '../../fixtures/sections/no-headings.json';
import singleColumn from '../../fixtures/sections/single-column.json';
import twoColumn from '../../fixtures/sections/two-column.json';

interface Expected {
  count: number;
  kinds: string[];
  titles: string[];
  levels: number[];
  parents: (number | null)[];
}

interface Fixture {
  meta: { docTextLength: number; expected: Expected };
  items: LayoutItem[];
}

/**
 * Fixtures store items only; the assembled text is their strings joined with a
 * single space, which is the same rule the generator used.
 */
function fixtureInput(fixture: Fixture): DetectSectionsInput {
  const docText = fixture.items.map((item) => item.str).join(' ');
  expect(docText.length).toBe(fixture.meta.docTextLength);
  const { norm, segments } = normalize(docText);
  return { items: fixture.items, docText, norm, segments };
}

function detectFixture(fixture: Fixture): SectionNode[] {
  return detectSections(fixtureInput(fixture));
}

const FIXTURES: { name: string; data: Fixture }[] = [
  { name: 'single-column', data: singleColumn },
  { name: 'two-column', data: twoColumn },
  { name: 'no-headings', data: noHeadings },
];

interface Line {
  text: string;
  size?: number;
  bold?: boolean;
  page?: number;
}

/** One item per line down a single column; `docText` joins them with spaces. */
function makeDoc(lines: Line[]): DetectSectionsInput {
  const cursors = new Map<number, number>();
  let offset = 0;

  const items: LayoutItem[] = lines.map((line) => {
    const page = line.page ?? 1;
    const size = line.size ?? 10;
    const y = cursors.get(page) ?? 72;
    cursors.set(page, y + size * 1.7);

    const item: LayoutItem = {
      page,
      x: 72,
      y,
      w: Math.max(size, line.text.length * size * 0.5),
      h: size * 1.2,
      str: line.text,
      charStart: offset,
      charEnd: offset + line.text.length,
      fontSize: size,
      bold: line.bold ?? false,
    };
    offset += line.text.length + 1;
    return item;
  });

  const docText = lines.map((line) => line.text).join(' ');
  const { norm, segments } = normalize(docText);
  return { items, docText, norm, segments };
}

function titles(sections: SectionNode[]): string[] {
  return sections.map((section) => section.title);
}

function parentIndexes(sections: SectionNode[]): (number | null)[] {
  const indexById = new Map(sections.map((section, index) => [section.id, index]));
  return sections.map((section) =>
    section.parent === null ? null : (indexById.get(section.parent) ?? null),
  );
}

function medianFontSize(items: LayoutItem[]): number {
  const sizes = items
    .filter((item) => !item.bold)
    .map((item) => item.fontSize)
    .sort((a, b) => a - b);
  return sizes[sizes.length >> 1] ?? 0;
}

describe('section fixtures', () => {
  it('two-column bodies use a 5% different median per column', () => {
    const left = medianFontSize(twoColumn.items.filter((item) => item.x < 300));
    const right = medianFontSize(twoColumn.items.filter((item) => item.x >= 300));

    expect(left).toBe(10);
    expect(right).toBe(10.5);
    expect(right / left).toBeCloseTo(1.05, 5);
  });

  it('two-column has a mid-document heading in the right column', () => {
    const method = twoColumn.items.find((item) => item.str === '2 Method');

    expect(method?.page).toBe(1);
    expect(method?.x).toBeGreaterThan(300);
    expect(method?.y).toBeGreaterThan(72);
  });
});

describe('detectSections fixtures', () => {
  it.each(FIXTURES)('$name matches the expected outline', ({ data }) => {
    const sections = detectFixture(data);
    const expected = data.meta.expected;

    expect(sections.length).toBe(expected.count);
    expect(sections.map((section) => section.kind)).toEqual(expected.kinds);
    expect(titles(sections)).toEqual(expected.titles);
    expect(sections.map((section) => section.level)).toEqual(expected.levels);
    expect(parentIndexes(sections)).toEqual(expected.parents);
  });

  it.each(FIXTURES)('$name keeps ranges ordered and siblings disjoint', ({ data }) => {
    const sections = detectFixture(data);

    for (let index = 1; index < sections.length; index += 1) {
      const previous = sections[index - 1];
      const current = sections[index];
      expect(previous).toBeDefined();
      expect(current).toBeDefined();
      if (previous === undefined || current === undefined) continue;
      expect(current.charStart).toBeGreaterThanOrEqual(previous.charStart);
      expect(current.charEnd).toBeGreaterThan(current.charStart);
    }

    const byParent = new Map<number, SectionNode[]>();
    for (const section of sections) {
      const key = section.parent === null ? -1 : sections.findIndex((s) => s.id === section.parent);
      const siblings = byParent.get(key) ?? [];
      siblings.push(section);
      byParent.set(key, siblings);
    }

    for (const siblings of byParent.values()) {
      for (let index = 1; index < siblings.length; index += 1) {
        const previous = siblings[index - 1];
        const current = siblings[index];
        if (previous === undefined || current === undefined) continue;
        expect(current.charStart).toBeGreaterThanOrEqual(previous.charEnd);
      }
    }

    for (const section of sections) {
      if (section.parent === null) continue;
      const parent = sections.find((candidate) => candidate.id === section.parent);
      expect(parent).toBeDefined();
      if (parent === undefined) continue;
      expect(section.charStart).toBeGreaterThanOrEqual(parent.charStart);
      expect(section.charEnd).toBeLessThanOrEqual(parent.charEnd);
    }
  });

  it.each(FIXTURES)('$name places every heading item inside its own section', ({ data }) => {
    const sections = detectFixture(data);

    for (const item of data.items) {
      const title = item.str.replace(/\s+/gu, ' ').trim();
      const section = sections.find(
        (candidate) => candidate.title === title && !/^Page \d+$/u.test(title),
      );
      if (section === undefined) continue;

      expect(item.charStart).toBeGreaterThanOrEqual(section.charStart);
      expect(item.charEnd).toBeLessThanOrEqual(section.charEnd);
    }
  });

  it.each(FIXTURES)('$name is deterministic', ({ data }) => {
    const first = detectFixture(data);
    const second = detectFixture(data);

    expect(second).toEqual(first);
    expect(new Set(first.map((section) => section.id)).size).toBe(first.length);
  });

  it('reports no sections for an empty layout', () => {
    const { norm, segments } = normalize('');
    expect(detectSections({ items: [], docText: '', norm, segments })).toEqual([]);
  });

  it('rejects a malformed layout instead of guessing', () => {
    const input = makeDoc([{ text: '1 Introduction', size: 12, bold: true }]);
    const broken: DetectSectionsInput = {
      ...input,
      items: input.items.map((item) => ({ ...item, charEnd: input.docText.length + 10 })),
    };

    expect(() => detectSections(broken)).toThrow(SectionInputError);
  });
});

describe('detectSections recognition', () => {
  it('recognises Abstract with and without bold', () => {
    const bold = detectSections(
      makeDoc([
        { text: 'Abstract', size: 12, bold: true },
        { text: 'We summarise the paper in one short paragraph.' },
        { text: 'The paragraph continues with the main finding of the work.' },
        { text: '1 Introduction', size: 12, bold: true },
        { text: 'The introduction starts here and continues.' },
        { text: 'It explains why section detection matters for anchors.' },
      ]),
    );

    expect(titles(bold)).toEqual(['Abstract', '1 Introduction']);
    expect(bold[0]?.kind).toBe('abstract');
    expect(bold[0]?.level).toBe(1);

    const regular = detectSections(
      makeDoc([
        { text: 'Abstract', size: 11 },
        { text: 'We summarise the paper in one short paragraph.' },
        { text: 'The paragraph continues with the main finding of the work.' },
        { text: '1 Introduction', size: 12, bold: true },
        { text: 'The introduction starts here and continues.' },
        { text: 'It explains why section detection matters for anchors.' },
      ]),
    );

    expect(regular[0]?.kind).toBe('abstract');
    expect(regular[1]?.kind).toBe('heading');
  });

  it('nests a level-2 heading under its level-1 parent', () => {
    const sections = detectSections(
      makeDoc([
        { text: '1 Method', size: 12, bold: true },
        { text: 'The method paragraph explains the detection pipeline.' },
        { text: '1.1 Setup', size: 11.5, bold: true },
        { text: 'The setup paragraph lives inside the subsection.' },
        { text: 'It lists the inputs the detector expects.' },
        { text: '1.2 Data', size: 11.5, bold: true },
        { text: 'The data paragraph also lives inside the section.' },
        { text: 'Both subsections share the same parent heading.' },
        { text: '2 Results', size: 12, bold: true },
        { text: 'The results close the paper.' },
      ]),
    );

    expect(titles(sections)).toEqual(['1 Method', '1.1 Setup', '1.2 Data', '2 Results']);
    expect(sections.map((section) => section.level)).toEqual([1, 2, 2, 1]);
    expect(parentIndexes(sections)).toEqual([null, 0, 0, null]);
    expect(sections[2]?.charStart).toBeGreaterThanOrEqual(sections[1]?.charEnd ?? 0);
  });

  it('treats bibliography-style headings as references', () => {
    const sections = detectSections(
      makeDoc([
        { text: '1 Introduction', size: 12, bold: true },
        { text: 'The introduction is short.' },
        { text: 'It still defines the size of the body text.' },
        { text: 'References', size: 12, bold: true },
        { text: 'Lovelace A. Notes on the analytical engine. 1843.' },
        { text: 'Hopper G. The education of a computer. 1952.' },
      ]),
    );

    expect(sections.map((section) => section.kind)).toEqual(['heading', 'references']);
    expect(sections[1]?.title).toBe('References');
  });

  it('recognises acknowledgments and lettered annexes', () => {
    const sections = detectSections(
      makeDoc([
        { text: '1 Introduction', size: 12, bold: true },
        { text: 'The introduction is short.' },
        { text: 'It still defines the size of the body text.' },
        { text: 'Acknowledgments', size: 12, bold: true },
        { text: 'We thank the reviewers for their time.' },
        { text: 'Their comments improved the detector.' },
        { text: 'A. Supplementary Results', size: 12, bold: true },
        { text: 'A.1 Extra Data', size: 11.5, bold: true },
        { text: 'Extra measurements are listed here.' },
        { text: 'They cover the remaining experiments.' },
      ]),
    );

    expect(titles(sections)).toEqual([
      '1 Introduction',
      'Acknowledgments',
      'A. Supplementary Results',
      'A.1 Extra Data',
    ]);
    expect(sections.map((section) => section.kind)).toEqual([
      'heading',
      'acknowledgments',
      'annex',
      'annex',
    ]);
    expect(sections[2]?.level).toBe(1);
    expect(sections[3]?.level).toBe(2);
    expect(sections[3]?.parent).toBe(sections[2]?.id);
  });

  it('recognises roman-numeral headings as ordinary headings', () => {
    const sections = detectSections(
      makeDoc([
        { text: 'I. Introduction', size: 12, bold: true },
        { text: 'The introduction is short.' },
        { text: 'II. Methods', size: 12, bold: true },
        { text: 'The methods paragraph is also short.' },
      ]),
    );

    expect(titles(sections)).toEqual(['I. Introduction', 'II. Methods']);
    expect(sections.map((section) => section.kind)).toEqual(['heading', 'heading']);
    expect(sections.map((section) => section.level)).toEqual([1, 1]);
  });

  it('adds Front matter for text before the first heading', () => {
    const sections = detectSections(
      makeDoc([
        { text: 'A Paper Title', size: 16, bold: true },
        { text: 'Ada Lovelace' },
        { text: 'Abstract', size: 12, bold: true },
        { text: 'The abstract body follows the heading.' },
        { text: '1 Introduction', size: 12, bold: true },
        { text: 'The introduction follows the abstract.' },
      ]),
    );

    expect(sections[0]?.title).toBe('Front matter');
    expect(sections[0]?.charStart).toBe(0);
    expect(sections[0]?.charEnd).toBeLessThanOrEqual(sections[1]?.charStart ?? 0);
    expect(sections[1]?.title).toBe('Abstract');
  });

  it('rejects a long sentence that only looks like a heading', () => {
    const prose = 'This bold sentence is long enough to read as prose and ends with a period.';
    const sections = detectSections(
      makeDoc([
        { text: '1 Introduction', size: 12, bold: true },
        { text: 'The introduction is short.' },
        { text: '2 Method', size: 12, bold: true },
        { text: 'The method paragraph is short.' },
        { text: prose, size: 10, bold: true },
      ]),
    );

    expect(titles(sections)).toEqual(['1 Introduction', '2 Method']);
    expect(sections.some((section) => section.title === prose)).toBe(false);
  });
});

describe('detectSections fallback', () => {
  it('falls back to one page section per page with fewer than two candidates', () => {
    const sections = detectSections(
      makeDoc([
        { text: '1 Introduction', size: 12, bold: true },
        { text: 'Only one candidate heading exists on this page.' },
        { text: 'A second page has no heading of its own.', page: 2 },
      ]),
    );

    expect(titles(sections)).toEqual(['Page 1', 'Page 2']);
    expect(sections.map((section) => section.kind)).toEqual(['heading', 'heading']);
    expect(sections.map((section) => section.level)).toEqual([1, 1]);
    expect(sections.map((section) => section.parent)).toEqual([null, null]);
    expect(sections.map((section) => section.pageStart)).toEqual([1, 2]);
  });

  it('falls back when there are no headings at all', () => {
    const sections = detectSections(
      makeDoc([
        { text: 'Body text without any heading or numbering on page one.' },
        { text: 'More body text follows on the second page.', page: 2 },
        { text: 'The fallback covers this third page too.', page: 2 },
      ]),
    );

    expect(titles(sections)).toEqual(['Page 1', 'Page 2']);
    expect(sections.every((section) => section.parent === null)).toBe(true);
  });

  it('keeps the fallback visible for a single page', () => {
    const sections = detectSections(
      makeDoc([
        { text: '1 Introduction', size: 12, bold: true },
        { text: 'A one page poster with a lone heading.' },
      ]),
    );

    expect(sections).toHaveLength(1);
    expect(sections[0]?.title).toBe('Page 1');
    expect(sections[0]?.pageStart).toBe(1);
    expect(sections[0]?.pageEnd).toBe(1);
  });
});
