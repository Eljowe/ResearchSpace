import { describe, expect, it } from 'vitest';
import type { ExportItem } from '../../../src/lib/export/bibtex';
import { renderRIS } from '../../../src/lib/export/ris';

type FixtureItem = ExportItem & { 'citation-key': string };

/** The same six item kinds the BibTeX round trip uses. */
const fixture: FixtureItem[] = [
  {
    id: 'src-journal',
    'citation-key': 'ioannidis2005why',
    type: 'article-journal',
    title: 'Why Most Published Research Findings Are False',
    author: [{ family: 'Ioannidis', given: 'John P. A.' }],
    issued: { 'date-parts': [[2005]] },
    'container-title': 'PLoS Medicine',
    volume: '2',
    issue: '8',
    page: 'e124',
    DOI: '10.1371/journal.pmed.0020124',
    URL: 'https://journals.plos.org/plosmedicine/article?id=10.1371/journal.pmed.0020124',
  },
  {
    id: 'src-conference',
    'citation-key': 'vaswani2017attention',
    type: 'paper-conference',
    title: 'Attention Is All You Need',
    author: [
      { family: 'Vaswani', given: 'Ashish' },
      { family: 'Shazeer', given: 'Noam' },
    ],
    issued: { 'date-parts': [[2017]] },
    'container-title': 'Advances in Neural Information Processing Systems',
    page: '5998-6008',
    DOI: '10.5555/3295222.3295349',
  },
  {
    id: 'src-preprint',
    'citation-key': 'devlin2019bert',
    type: 'article',
    title: 'BERT: Pre-training of Deep Bidirectional Transformers',
    author: [{ family: 'Devlin', given: 'Jacob' }],
    issued: { 'date-parts': [[2019]] },
    'container-title': 'arXiv',
    page: '1-15',
    DOI: '10.48550/arXiv.1810.04805',
    URL: 'https://arxiv.org/abs/1810.04805',
  },
  {
    id: 'src-chapter',
    'citation-key': 'garcia2018attention',
    type: 'chapter',
    title: 'Attention and Memory',
    author: [{ family: 'García', given: 'Ana' }],
    editor: [{ family: 'Smith', given: 'Jane' }],
    issued: { 'date-parts': [[2018]] },
    'container-title': 'Handbook of Cognitive Science',
    page: '45-67',
    publisher: 'Academic Press',
    'publisher-place': 'London',
    DOI: '10.1234/handbook.2018.45',
  },
  {
    id: 'src-book',
    'citation-key': 'strunk1918elements',
    type: 'book',
    title: 'The Elements of Style',
    author: [{ family: 'Strunk', given: 'William' }],
    issued: { 'date-parts': [[1918]] },
    page: '1-350',
    publisher: 'Harcourt',
    'publisher-place': 'New York',
    DOI: '10.1000/strunk_1918',
  },
  {
    id: 'src-report',
    'citation-key': 'anon2024state',
    type: 'report',
    title: 'The State of AI Report 2024',
    issued: { 'date-parts': [[2024]] },
    page: '12-18, 20',
    publisher: 'AI Index',
    DOI: '10.1234/state_of_ai_2024',
    URL: 'https://aiindex.stanford.edu/report/',
  },
];

function records(output: string): string[][] {
  return output.split(/\n\n/).map((block) => block.split('\n').filter((line) => line.length > 0));
}

function recordFor(output: string, key: string): string[] {
  const record = records(output).find((block) => block.includes(`ID  - ${key}`));
  if (record === undefined) throw new Error(`missing record ${key}`);
  return record;
}

describe('renderRIS', () => {
  it('returns an empty string for an empty library', () => {
    expect(renderRIS([])).toBe('');
  });

  it('is deterministic', () => {
    expect(renderRIS(fixture)).toBe(renderRIS(fixture));
  });

  it('maps types and writes one record per item in input order', () => {
    const output = renderRIS(fixture);

    expect(records(output).map((record) => record[0])).toEqual([
      'TY  - JOUR',
      'TY  - CONF',
      'TY  - GEN',
      'TY  - CHAP',
      'TY  - BOOK',
      'TY  - RPRT',
    ]);
    expect(records(output)).toHaveLength(fixture.length);
  });

  it('orders TY, AU, TI, PY and ER in every record', () => {
    const output = renderRIS(fixture);

    for (const [index, record] of records(output).entries()) {
      const item = fixture[index];
      if (item === undefined) throw new Error(`unexpected record ${index}`);

      const tags = record.map((line) => line.slice(0, 2));
      expect(record[0]).toMatch(/^TY  - /);
      expect(record[record.length - 1]).toBe('ER  - ');
      expect(tags.indexOf('TI')).toBeGreaterThan(tags.indexOf('TY'));
      expect(tags.indexOf('PY')).toBeGreaterThan(tags.indexOf('TI'));
      expect(tags.indexOf('ER')).toBe(tags.length - 1);
      expect(record).toContain('ID  - ' + item['citation-key']);

      if (item.author === undefined) {
        expect(tags).not.toContain('AU');
      } else {
        expect(tags.filter((tag) => tag === 'AU')).toHaveLength(item.author.length);
        expect(tags.indexOf('AU')).toBeGreaterThan(tags.indexOf('TY'));
        expect(tags.lastIndexOf('AU')).toBeLessThan(tags.indexOf('TI'));
      }
    }
  });

  it('writes the journal fields with JO and the bare DOI', () => {
    const journal = recordFor(renderRIS(fixture), 'ioannidis2005why');

    expect(journal).toContain('AU  - Ioannidis, John P. A.');
    expect(journal).toContain('TI  - Why Most Published Research Findings Are False');
    expect(journal).toContain('JO  - PLoS Medicine');
    expect(journal).toContain('PY  - 2005');
    expect(journal).toContain('VL  - 2');
    expect(journal).toContain('IS  - 8');
    expect(journal).toContain('DO  - 10.1371/journal.pmed.0020124');
    expect(journal).toContain(
      'UR  - https://journals.plos.org/plosmedicine/article?id=10.1371/journal.pmed.0020124',
    );
  });

  it('uses T2 for non-journal containers and writes the publisher', () => {
    const output = renderRIS(fixture);
    const conference = recordFor(output, 'vaswani2017attention');
    const chapter = recordFor(output, 'garcia2018attention');
    const book = recordFor(output, 'strunk1918elements');

    expect(conference).toContain('T2  - Advances in Neural Information Processing Systems');
    expect(chapter).toContain('T2  - Handbook of Cognitive Science');
    expect(chapter).toContain('PB  - Academic Press');
    expect(book).toContain('PB  - Harcourt');
  });

  it('splits page ranges into SP and EP', () => {
    const output = renderRIS(fixture);
    const conference = recordFor(output, 'vaswani2017attention');
    const chapter = recordFor(output, 'garcia2018attention');

    expect(conference).toContain('SP  - 5998');
    expect(conference).toContain('EP  - 6008');
    expect(chapter).toContain('SP  - 45');
    expect(chapter).toContain('EP  - 67');
  });

  it('writes a single page to SP only', () => {
    const journal = recordFor(renderRIS(fixture), 'ioannidis2005why');

    expect(journal).toContain('SP  - e124');
    expect(journal.some((line) => line.startsWith('EP  - '))).toBe(false);
  });

  it('keeps an unparsable page string whole in SP', () => {
    const report = recordFor(renderRIS(fixture), 'anon2024state');

    expect(report).toContain('SP  - 12-18, 20');
    expect(report.some((line) => line.startsWith('EP  - '))).toBe(false);
  });

  it('writes a full issued date as PY year/month/day', () => {
    const output = renderRIS([
      {
        id: 'dated',
        type: 'webpage',
        title: 'A dated page',
        issued: { 'date-parts': [[2020, 6, 12]] },
      },
    ]);

    expect(output).toContain('TY  - GEN');
    expect(output).toContain('PY  - 2020/6/12');
  });

  it('keeps UTF-8 names and values byte-for-byte', () => {
    const output = renderRIS(fixture);
    const decoded = new TextDecoder('utf-8').decode(new TextEncoder().encode(output));

    expect(decoded).toBe(output);
    expect(output).toContain('AU  - García, Ana');
    expect(output).not.toContain('Garc\\');
  });

  it('collapses line breaks and control characters so a record keeps one line per tag', () => {
    const output = renderRIS([
      {
        id: 'broken',
        type: 'article-journal',
        title: 'A title\nthat spans\r\ntwo lines',
        author: [{ family: 'Doe\nJane', given: 'A.\tB.' }],
        'container-title': 'Journal\u0000of\u2028Tests',
        page: '12-\n18',
        DOI: '10.1000/line\nbreak',
        URL: 'https://example.org/a\nb',
      },
    ]);

    expect(output).toMatch(/^TI {2}- A title that spans two lines$/m);
    expect(output).toContain('AU  - Doe Jane, A. B.');
    expect(output).toContain('JO  - Journal of Tests');
    expect(output).toContain('SP  - 12');
    expect(output).toContain('EP  - 18');
    expect(output).toContain('DO  - 10.1000/line break');
    expect(output).toContain('UR  - https://example.org/a b');
    for (const line of output.split('\n')) {
      expect(line).toMatch(/^(?:[A-Z][A-Z0-9]  - .*|)$/);
    }
    expect(output.match(/^TY {2}- /gm)).toHaveLength(1);
  });
});
