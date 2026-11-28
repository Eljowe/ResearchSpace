import { describe, expect, it } from 'vitest';
import type { LayoutItem } from '../../../src/lib/anchor/types';
import { normalize } from '../../../src/lib/text/normalize';
import {
  SectionInputError,
  detectSections,
  isBackMatterSection,
  sectionRoleForTitle,
  withoutBackMatter,
  type DetectSectionsInput,
  type SectionKind,
  type SectionNode,
  type SectionRole,
} from '../../../src/lib/text/sections';
import finnishThesis from '../../fixtures/sections/finnish-thesis.json';
import noHeadings from '../../fixtures/sections/no-headings.json';
import singleColumn from '../../fixtures/sections/single-column.json';
import twoColumn from '../../fixtures/sections/two-column.json';

interface Expected {
  count: number;
  kinds: string[];
  titles: string[];
  levels: number[];
  parents: (number | null)[];
  roles?: string[];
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
  { name: 'finnish-thesis', data: finnishThesis },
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
    if (expected.roles !== undefined) {
      expect(sections.map((section) => section.role)).toEqual(expected.roles);
    }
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

  it('marks pages from a body-size back-matter keyword onward', () => {
    const sections = detectSections(
      makeDoc([
        { text: 'Body text on the first page.' },
        { text: 'More body text on the first page.' },
        { text: 'Body text on the second page.', page: 2 },
        { text: 'Lähteet', page: 3 },
        { text: 'Meikäläinen M. Koneoppiminen. 2024.', page: 3 },
        { text: 'Kyselylomake on liitteenä.', page: 4 },
      ]),
    );

    expect(titles(sections)).toEqual(['Page 1', 'Page 2', 'Page 3', 'Page 4']);
    expect(sections.map((section) => section.role)).toEqual([
      'body',
      'body',
      'back-matter',
      'back-matter',
    ]);
  });

  it('does not start back matter from a table-of-contents page line', () => {
    const sections = detectSections(
      makeDoc([
        { text: 'Body text on the first page.' },
        { text: 'Body text on the second page.', page: 2 },
        { text: 'Lähteet .......... 45', page: 3 },
        { text: 'Meikäläinen M. Koneoppiminen. 2024.', page: 3 },
        { text: 'Kyselylomake on liitteenä.', page: 4 },
      ]),
    );

    expect(titles(sections)).toEqual(['Page 1', 'Page 2', 'Page 3', 'Page 4']);
    expect(sections.every((section) => section.role === 'body')).toBe(true);
  });
});

describe('sectionRoleForTitle', () => {
  const ROLES: { title: string; role: SectionRole }[] = [
    { title: 'Abstract', role: 'abstract' },
    { title: 'Tiivistelmä', role: 'abstract' },
    { title: '1 Introduction', role: 'introduction' },
    { title: '2 Background', role: 'introduction' },
    { title: '2 Aineisto ja menetelmät', role: 'method' },
    { title: '2.1 Menetelmät', role: 'method' },
    { title: '1.2 Tulokset', role: 'results' },
    { title: 'Results and discussion', role: 'results' },
    { title: '3 Pohdinta', role: 'discussion' },
    { title: '4 Johtopäätökset', role: 'conclusion' },
    { title: '5 Yhteenveto', role: 'conclusion' },
    { title: 'References', role: 'back-matter' },
    { title: 'LÄHTEET', role: 'back-matter' },
    { title: 'Liite 1', role: 'back-matter' },
    { title: 'Appendix B', role: 'back-matter' },
    { title: 'Sisällys', role: 'back-matter' },
    { title: 'A.1 Secondary outcomes', role: 'body' },
    { title: 'Front matter', role: 'body' },
    { title: '', role: 'body' },
  ];

  it.each(ROLES)('$title reads as $role', ({ title, role }) => {
    expect(sectionRoleForTitle(title)).toBe(role);
  });

  it('gives back matter precedence over another named role', () => {
    expect(sectionRoleForTitle('References and further reading')).toBe('back-matter');
    expect(sectionRoleForTitle('Appendix A: Results')).toBe('back-matter');
  });
});

describe('detectSections roles', () => {
  it('inherits a missing role from the parent and lets a subsection override it', () => {
    const sections = detectSections(
      makeDoc([
        { text: '1 Method', size: 12, bold: true },
        { text: 'The method paragraph explains the detection pipeline.' },
        { text: '1.1 Setup', size: 11.5, bold: true },
        { text: 'The setup paragraph lives inside the subsection.' },
        { text: '1.2 Evaluation', size: 11.5, bold: true },
        { text: 'The evaluation paragraph also lives inside the section.' },
        { text: '2 Results', size: 12, bold: true },
        { text: 'The results close the paper.' },
        { text: 'References', size: 12, bold: true },
        { text: 'Lovelace A. Notes on the analytical engine. 1843.' },
        { text: 'A.1 Further Reading', size: 11.5, bold: true },
        { text: 'More bibliography entries follow here.' },
      ]),
    );

    expect(titles(sections)).toEqual([
      '1 Method',
      '1.1 Setup',
      '1.2 Evaluation',
      '2 Results',
      'References',
      'A.1 Further Reading',
    ]);
    expect(sections.map((section) => section.role)).toEqual([
      'method',
      'method',
      'results',
      'results',
      'back-matter',
      'back-matter',
    ]);
    // Nothing under a back-matter parent escapes it, whatever its own title.
    expect(sections[5]?.parent).toBe(sections[4]?.id);
  });

  it('marks a heading after an appendix in the second half as back matter', () => {
    const input = makeDoc([
      { text: '1 Method', size: 12, bold: true },
      {
        text: 'The method paragraph explains the detection pipeline in detail. '.repeat(8),
      },
      { text: 'Appendix A: Extra Data', size: 12, bold: true },
      { text: 'The appendix lists the extra measurements.' },
      { text: '6 Limitations', size: 12, bold: true },
      { text: 'The study covers a single dataset.' },
      { text: '7 Discussion', size: 12, bold: true },
      { text: 'The discussion weighs the limitations.' },
      { text: 'References', size: 12, bold: true },
      { text: 'Lovelace A. Notes on the analytical engine. 1843.' },
    ]);

    const appendix = input.items.find((item) => item.str === 'Appendix A: Extra Data');
    expect(appendix?.charStart).toBeGreaterThanOrEqual(input.docText.length / 2);

    const sections = detectSections(input);

    expect(titles(sections)).toEqual([
      '1 Method',
      'Appendix A: Extra Data',
      '6 Limitations',
      '7 Discussion',
      'References',
    ]);
    expect(sections.map((section) => section.role)).toEqual([
      'method',
      'back-matter',
      'back-matter',
      'discussion',
      'back-matter',
    ]);
  });

  it('keeps a back-matter keyword out when a table-of-contents line carries leaders', () => {
    const sections = detectSections(
      makeDoc([
        { text: '1 Introduction', size: 12, bold: true },
        { text: 'The introduction is short.' },
        { text: 'It still defines the size of the body text.' },
        { text: 'Liite 1: Kyselylomake' },
        { text: 'Kyselylomakkeen kysymykset on esitetty kokonaisuudessaan.' },
        { text: 'Liite 2: Lomake ......... 30' },
        { text: 'Lisää lomakkeita seuraa myöhemmin.' },
      ]),
    );

    expect(titles(sections)).toEqual(['1 Introduction', 'Liite 1: Kyselylomake']);
    expect(sections.map((section) => section.role)).toEqual(['introduction', 'back-matter']);
  });
});

/** A section node with the fields role filtering reads; everything else is fixed. */
function sectionNode(
  id: string,
  role: SectionRole,
  kind: SectionKind,
  charStart: number,
  charEnd: number,
): SectionNode {
  return {
    id,
    kind,
    role,
    level: 1,
    title: id,
    charStart,
    charEnd,
    pageStart: 1,
    pageEnd: 1,
    parent: null,
  };
}

describe('isBackMatterSection', () => {
  it.each([
    {
      label: 'a back-matter role',
      section: { role: 'back-matter', kind: 'heading' },
      expected: true,
    },
    { label: 'references', section: { role: 'body', kind: 'references' }, expected: true },
    {
      label: 'acknowledgements',
      section: { role: 'body', kind: 'acknowledgments' },
      expected: true,
    },
    { label: 'an annex', section: { role: 'body', kind: 'annex' }, expected: true },
    { label: 'a discussion', section: { role: 'discussion', kind: 'heading' }, expected: false },
    { label: 'an abstract', section: { role: 'abstract', kind: 'abstract' }, expected: false },
    { label: 'a hand-built body section', section: { kind: 'heading' }, expected: false },
  ] as const)('reports $label as $expected', ({ section, expected }) => {
    expect(isBackMatterSection(section)).toBe(expected);
  });
});

describe('withoutBackMatter', () => {
  it('drops references, acknowledgements, annexes and back-matter roles', () => {
    const sections = [
      sectionNode('front', 'body', 'heading', 0, 100),
      sectionNode('abstract', 'abstract', 'abstract', 100, 200),
      sectionNode('intro', 'introduction', 'heading', 200, 400),
      sectionNode('refs', 'back-matter', 'references', 400, 700),
      sectionNode('acks', 'back-matter', 'acknowledgments', 700, 800),
      sectionNode('annex', 'back-matter', 'annex', 800, 900),
    ];

    expect(withoutBackMatter(sections).map((section) => section.id)).toEqual([
      'front',
      'abstract',
      'intro',
    ]);
  });

  it('drops back matter by kind when a hand-built section carries no role', () => {
    const sections = [
      { id: 'intro', kind: 'heading' as const, charStart: 0, charEnd: 100 },
      { id: 'refs', kind: 'references' as const, charStart: 100, charEnd: 200 },
    ];

    expect(withoutBackMatter(sections).map((section) => section.id)).toEqual(['intro']);
  });

  it('keeps everything when every section is back matter', () => {
    const sections = [
      sectionNode('refs', 'back-matter', 'references', 0, 100),
      sectionNode('annex', 'back-matter', 'annex', 100, 200),
    ];

    expect(withoutBackMatter(sections).map((section) => section.id)).toEqual(['refs', 'annex']);
  });

  it('keeps everything when back matter would drop more than 60% of the characters', () => {
    const sections = [
      sectionNode('body', 'introduction', 'heading', 0, 39),
      sectionNode('refs', 'back-matter', 'references', 39, 100),
    ];

    expect(withoutBackMatter(sections).map((section) => section.id)).toEqual(['body', 'refs']);
  });

  it('still drops back matter at exactly 60%', () => {
    const sections = [
      sectionNode('body', 'introduction', 'heading', 0, 40),
      sectionNode('refs', 'back-matter', 'references', 40, 100),
    ];

    expect(withoutBackMatter(sections).map((section) => section.id)).toEqual(['body']);
  });
});
