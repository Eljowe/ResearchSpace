/**
 * generate.ts - rebuild the committed section-detection fixtures.
 *
 * Run from the repository root with plain Node (23+, no dependencies):
 *
 *   node tests/fixtures/sections/generate.ts
 *
 * Every fixture is synthetic and deterministic: the same script always writes
 * byte-identical JSON. `items` are in reading order and `docText` is their
 * strings joined with a single space, so the test can rebuild the text and
 * check `meta.docTextLength` without a stored copy.
 *
 * `meta.expected` is the outline the detector must produce; it is written by
 * hand from the fixture layout, never by calling the detector, so the fixtures
 * test the implementation rather than echo it.
 *
 * Geometry: US Letter in PDF points (595 x 842). Single-column text spans
 * x=50..545; two-column text uses x=50..285 and x=310..545. Body sizes differ
 * between the columns by 5% in `two-column.json` to exercise the body median.
 */

import { writeFileSync } from 'node:fs';

const PAGE_WIDTH = 595;
const PAGE_HEIGHT = 842;
const MARGIN = 50;
const FULL_WIDTH = PAGE_WIDTH - 2 * MARGIN;
const COLUMN_WIDTH = 235;
const LEFT_X = MARGIN;
const RIGHT_X = 310;
const TOP = 72;
/** Baseline-to-baseline distance as a multiple of the font size. */
const LINE_STEP = 1.7;

/** 0 = full width, 1 = left column, 2 = right column. */
type Column = 0 | 1 | 2;

interface Block {
  page: number;
  column: Column;
  text: string;
  size?: number;
  bold?: boolean;
}

interface Item {
  page: number;
  x: number;
  y: number;
  w: number;
  h: number;
  str: string;
  charStart: number;
  charEnd: number;
  fontSize: number;
  bold: boolean;
}

interface Expected {
  count: number;
  kinds: string[];
  titles: string[];
  levels: number[];
  /** 0-based index of the parent section, or null. */
  parents: (number | null)[];
  /**
   * Detected roles in output order. Optional so the English fixtures stay
   * byte-identical; the Finnish thesis fixture is the one that pins roles.
   */
  roles?: string[];
}

interface Fixture {
  meta: {
    docTextLength: number;
    expected: Expected;
  };
  items: Item[];
}

const DEFAULT_BODY_SIZE = 10;

function layout(blocks: Block[], bodySize: number = DEFAULT_BODY_SIZE): Fixture {
  const cursors = new Map<string, number>();
  const items: Item[] = [];
  let cursor = 0;

  for (const block of blocks) {
    const size = block.size ?? bodySize;
    const key = `${block.page}:${block.column}`;
    const x = block.column === 2 ? RIGHT_X : LEFT_X;
    const width = block.column === 0 ? FULL_WIDTH : COLUMN_WIDTH;
    const y = cursors.get(key) ?? TOP;

    items.push({
      page: block.page,
      x,
      y,
      w: Math.min(width, Math.max(size, block.text.length * size * 0.5)),
      h: size * 1.2,
      str: block.text,
      charStart: cursor,
      charEnd: cursor + block.text.length,
      fontSize: size,
      bold: block.bold ?? false,
    });

    cursors.set(key, y + size * LINE_STEP);
    cursor += block.text.length + 1;
  }

  return {
    meta: {
      docTextLength: 0,
      expected: { count: 0, kinds: [], titles: [], levels: [], parents: [] },
    },
    items,
  };
}

function withExpected(items: Item[], expected: Expected): Fixture {
  const docText = items.map((item) => item.str).join(' ');
  return {
    meta: { docTextLength: docText.length, expected },
    items,
  };
}

/** Guard against hand-edited offsets: every item's range must match its text. */
function check(fixture: Fixture, name: string): void {
  const docText = fixture.items.map((item) => item.str).join(' ');
  if (docText.length !== fixture.meta.docTextLength) {
    throw new Error(`${name}: docTextLength ${fixture.meta.docTextLength} != ${docText.length}`);
  }

  for (const item of fixture.items) {
    const str = docText.slice(item.charStart, item.charEnd);
    if (str !== item.str) {
      throw new Error(`${name}: item at ${item.charStart} reads "${str}", expected "${item.str}"`);
    }
    if (item.page < 1 || item.page > 99) {
      throw new Error(`${name}: page ${item.page} is outside 1..99`);
    }
    if (item.x < 0 || item.x + item.w > PAGE_WIDTH || item.y < 0 || item.y + item.h > PAGE_HEIGHT) {
      throw new Error(`${name}: item "${item.str}" leaves the page box`);
    }
  }
  if (fixture.meta.expected.count !== fixture.meta.expected.kinds.length) {
    throw new Error(`${name}: expected.count does not match expected.kinds`);
  }
  const roles = fixture.meta.expected.roles;
  if (roles !== undefined && roles.length !== fixture.meta.expected.count) {
    throw new Error(`${name}: expected.roles does not match expected.count`);
  }
}

const singleColumnBlocks: Block[] = [
  {
    page: 1,
    column: 0,
    text: 'Sparse Retrieval for Grounded Research Briefs',
    size: 16,
    bold: true,
  },
  { page: 1, column: 0, text: 'Ada Lovelace and Grace Hopper', size: 11 },
  { page: 1, column: 0, text: 'Abstract', size: 12, bold: true },
  {
    page: 1,
    column: 0,
    text: 'We study how sparse retrieval supports grounded summaries of long research papers.',
  },
  { page: 1, column: 0, text: 'Our method recovers verbatim evidence across sections and pages.' },
  { page: 1, column: 0, text: '1 Introduction', size: 12, bold: true },
  {
    page: 1,
    column: 0,
    text: 'Reading a long paper is slow, and summaries drift away from the source.',
  },
  {
    page: 1,
    column: 0,
    text: 'We ask whether section structure helps anchors land on the right page.',
  },
  { page: 2, column: 0, text: '2 Method', size: 12, bold: true },
  {
    page: 2,
    column: 0,
    text: 'We detect headings from font size, font weight and numbering patterns.',
  },
  { page: 2, column: 0, text: 'Sections then constrain where a quote may resolve.' },
  { page: 2, column: 0, text: '2.1 Encoder', size: 11.5, bold: true },
  { page: 2, column: 0, text: 'The encoder maps each item to a normalised range and a page.' },
  { page: 2, column: 0, text: '3 Results', size: 12, bold: true },
  { page: 2, column: 0, text: 'Detection agrees with the gold outline on nine of ten papers.' },
  { page: 3, column: 0, text: '4 Conclusion', size: 12, bold: true },
  { page: 3, column: 0, text: 'Section ranges are cheap to compute and easy to persist.' },
  { page: 3, column: 0, text: 'References', size: 12, bold: true },
  { page: 3, column: 0, text: 'Lovelace A. Notes on the analytical engine. 1843.' },
  { page: 3, column: 0, text: 'Hopper G. The education of a computer. 1952.' },
];

const twoColumnBlocks: Block[] = [
  { page: 1, column: 1, text: 'Section Signals in Two Column Papers', size: 16, bold: true },
  { page: 1, column: 1, text: 'Ada Lovelace and Grace Hopper', size: 11 },
  { page: 1, column: 1, text: 'Abstract', size: 12, bold: true },
  { page: 1, column: 1, text: 'We test heading detection on a two column layout.', size: 10 },
  {
    page: 1,
    column: 1,
    text: 'Body text in each column is set a little differently.',
    size: 10,
  },
  { page: 1, column: 1, text: '1 Introduction', size: 12, bold: true },
  {
    page: 1,
    column: 1,
    text: 'Two column papers read down the left column, then the right.',
    size: 10,
  },
  {
    page: 1,
    column: 1,
    text: 'The reading order is what the text layer already gives us.',
    size: 10,
  },
  { page: 1, column: 2, text: 'A heading may appear halfway down the right column.', size: 10.5 },
  { page: 1, column: 2, text: '2 Method', size: 12, bold: true },
  {
    page: 1,
    column: 2,
    text: 'We group items into lines and candidate runs by geometry.',
    size: 10.5,
  },
  {
    page: 1,
    column: 2,
    text: 'Numbering patterns decide the level of each candidate.',
    size: 10.5,
  },
  { page: 2, column: 1, text: '2.1 Encoder', size: 11.5, bold: true },
  { page: 2, column: 1, text: 'The encoder normalises text and maps ranges to pages.', size: 10 },
  { page: 2, column: 1, text: '3 Results', size: 12, bold: true },
  { page: 2, column: 1, text: 'All headings are found despite the column size shift.', size: 10 },
  { page: 2, column: 2, text: '4 Conclusion', size: 12, bold: true },
  {
    page: 2,
    column: 2,
    text: 'Column aware geometry keeps detection simple and stable.',
    size: 10.5,
  },
  { page: 2, column: 2, text: 'References', size: 12, bold: true },
  { page: 2, column: 2, text: 'Lovelace A. Notes on the analytical engine. 1843.', size: 10.5 },
  { page: 2, column: 2, text: 'Hopper G. The education of a computer. 1952.', size: 10.5 },
];

const noHeadingBlocks: Block[] = [
  { page: 1, column: 0, text: 'Long documents accumulate detail that short summaries lose.' },
  { page: 1, column: 0, text: 'Retrieval over the full text keeps every claim close to a source.' },
  {
    page: 1,
    column: 0,
    text: 'We read each page in order and keep the original character offsets.',
  },
  { page: 1, column: 0, text: 'Nothing on this page looks like a heading at any size.' },
  {
    page: 2,
    column: 0,
    text: 'Anchors map a quote back to the page and the rectangle it came from.',
  },
  { page: 2, column: 0, text: 'Fuzzy matching tolerates a dropped word or a changed hyphen.' },
  { page: 2, column: 0, text: 'The page hint reorders candidates but never decides acceptance.' },
  {
    page: 2,
    column: 0,
    text: 'Every stored anchor keeps a short prefix and suffix for re-anchoring.',
  },
  { page: 3, column: 0, text: 'Re-anchoring runs after a new extraction and keeps claims alive.' },
  { page: 3, column: 0, text: 'Orphans are visible in review instead of disappearing silently.' },
  { page: 3, column: 0, text: 'This layout has no headings, so the outline falls back to pages.' },
];

const finnishThesisBlocks: Block[] = [
  {
    page: 1,
    column: 0,
    text: 'Koneoppiminen tutkimusaineiston luokittelussa',
    size: 16,
    bold: true,
  },
  { page: 1, column: 0, text: 'Matti Meikäläinen', size: 11 },
  { page: 1, column: 0, text: 'Tiivistelmä', size: 12, bold: true },
  {
    page: 1,
    column: 0,
    text: 'Tutkimus tarkastelee koneoppimisen käyttöä tutkimusaineiston luokittelussa.',
  },
  { page: 1, column: 0, text: 'Menetelmä yhdistää piirreirrotuksen ja ohjatun oppimisen.' },
  { page: 1, column: 0, text: '1 Johdanto', size: 12, bold: true },
  { page: 1, column: 0, text: 'Tutkimusaineiston määrä kasvaa nopeasti.' },
  { page: 1, column: 0, text: 'Automaattinen luokittelu vähentää käsityötä.' },
  { page: 2, column: 0, text: '2 Aineisto ja menetelmät', size: 12, bold: true },
  { page: 2, column: 0, text: 'Aineisto koostuu kolmesta tutkimusprojektista.' },
  {
    page: 2,
    column: 0,
    text: 'Jokainen projekti sisältää dokumentteja ja niiden luokkamerkinnät.',
  },
  { page: 2, column: 0, text: '2.1 Luokittelun kulku', size: 11.5, bold: true },
  { page: 2, column: 0, text: 'Luokittelu etenee esikäsittelystä mallin opetukseen.' },
  { page: 2, column: 0, text: 'Mallin tarkkuutta arvioidaan ristiinvalidoinnilla.' },
  { page: 2, column: 0, text: '3 Tulokset', size: 12, bold: true },
  { page: 2, column: 0, text: 'Luokittelu saavutti korkean tarkkuuden kaikissa projekteissa.' },
  { page: 3, column: 0, text: '4 Pohdinta', size: 12, bold: true },
  { page: 3, column: 0, text: 'Tulokset viittaavat siihen, että menetelmä on käyttökelpoinen.' },
  { page: 3, column: 0, text: '5 Johtopäätökset', size: 12, bold: true },
  { page: 3, column: 0, text: 'Automaattinen luokittelu säästää asiantuntijan aikaa.' },
  { page: 3, column: 0, text: 'Lähteet', size: 12, bold: true },
  { page: 3, column: 0, text: 'Meikäläinen M. Koneoppiminen. 2024.' },
  { page: 3, column: 0, text: 'Liite 1: Kyselylomake', size: 12, bold: true },
  { page: 3, column: 0, text: 'Kyselylomakkeen kysymykset on esitetty kokonaisuudessaan.' },
];

const SECTIONED: Expected = {
  count: 8,
  kinds: [
    'heading',
    'abstract',
    'heading',
    'heading',
    'heading',
    'heading',
    'heading',
    'references',
  ],
  titles: [
    'Front matter',
    'Abstract',
    '1 Introduction',
    '2 Method',
    '2.1 Encoder',
    '3 Results',
    '4 Conclusion',
    'References',
  ],
  levels: [1, 1, 1, 1, 2, 1, 1, 1],
  parents: [null, null, null, null, 3, null, null, null],
};

const FALLBACK: Expected = {
  count: 3,
  kinds: ['heading', 'heading', 'heading'],
  titles: ['Page 1', 'Page 2', 'Page 3'],
  levels: [1, 1, 1],
  parents: [null, null, null],
};

const FINNISH_THESIS: Expected = {
  count: 10,
  kinds: [
    'heading',
    'abstract',
    'heading',
    'heading',
    'heading',
    'heading',
    'heading',
    'heading',
    'references',
    'annex',
  ],
  titles: [
    'Front matter',
    'Tiivistelmä',
    '1 Johdanto',
    '2 Aineisto ja menetelmät',
    '2.1 Luokittelun kulku',
    '3 Tulokset',
    '4 Pohdinta',
    '5 Johtopäätökset',
    'Lähteet',
    'Liite 1: Kyselylomake',
  ],
  levels: [1, 1, 1, 1, 2, 1, 1, 1, 1, 1],
  parents: [null, null, null, null, 3, null, null, null, null, null],
  roles: [
    'body',
    'abstract',
    'introduction',
    'method',
    // "Luokittelun kulku" names no role, so it inherits its parent's `method`.
    'method',
    'results',
    'discussion',
    'conclusion',
    'back-matter',
    'back-matter',
  ],
};

const fixtures: { name: string; fixture: Fixture }[] = [
  { name: 'single-column', fixture: withExpected(layout(singleColumnBlocks).items, SECTIONED) },
  { name: 'two-column', fixture: withExpected(layout(twoColumnBlocks).items, SECTIONED) },
  { name: 'no-headings', fixture: withExpected(layout(noHeadingBlocks).items, FALLBACK) },
  {
    name: 'finnish-thesis',
    fixture: withExpected(layout(finnishThesisBlocks).items, FINNISH_THESIS),
  },
];

/** Matches the repository's Prettier `printWidth`. */
const PRINT_WIDTH = 100;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function renderArray(values: unknown[], indent: number, prefix: number): string {
  if (values.length === 0) return '[]';

  const inline = `[${values.map((value) => JSON.stringify(value)).join(', ')}]`;
  const scalarOnly = values.every((value) => !isRecord(value) && !Array.isArray(value));
  if (scalarOnly && indent + prefix + inline.length <= PRINT_WIDTH) return inline;

  const pad = ' '.repeat(indent + 2);
  const body = values.map((value) => `${pad}${renderJson(value, indent + 2, 0)}`).join(',\n');
  return `[\n${body}\n${' '.repeat(indent)}]`;
}

function renderObject(record: Record<string, unknown>, indent: number): string {
  const keys = Object.keys(record);
  if (keys.length === 0) return '{}';

  const pad = ' '.repeat(indent + 2);
  const body = keys
    .map((key) => {
      const label = `${JSON.stringify(key)}: `;
      return `${pad}${label}${renderJson(record[key], indent + 2, label.length)}`;
    })
    .join(',\n');
  return `{\n${body}\n${' '.repeat(indent)}}`;
}

/**
 * Prettier-compatible JSON: objects always expanded, scalar arrays inline when
 * the whole line fits. Keeps `prettier --check` green for the committed files.
 */
function renderJson(value: unknown, indent: number, prefix: number): string {
  if (Array.isArray(value)) return renderArray(value, indent, prefix);
  if (isRecord(value)) return renderObject(value, indent);
  return JSON.stringify(value) ?? 'null';
}

for (const { name, fixture } of fixtures) {
  check(fixture, name);
  writeFileSync(new URL(`./${name}.json`, import.meta.url), `${renderJson(fixture, 0, 0)}\n`);
}
