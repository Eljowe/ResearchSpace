import { Cite } from '@citation-js/core';
import '@citation-js/plugin-bibtex';
import { describe, expect, it } from 'vitest';
import { citeKey } from '../../../src/lib/csl/citeKey';
import type { CslItem } from '../../../src/lib/csl/types';
import { renderBibTeX, type ExportItem } from '../../../src/lib/export/bibtex';

type FixtureItem = ExportItem & { 'citation-key': string };

/** Six item kinds the exporter contract must cover, all with a stored key. */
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

interface ParsedEntry {
  'citation-key'?: string;
  title?: string;
  author?: Array<{ family?: string; given?: string }>;
  issued?: { 'date-parts'?: number[][] };
  DOI?: string;
  page?: string;
}

/**
 * citation-js keeps parsed entries on `data`, which our minimal declaration
 * does not expose. The cast is guarded so a plugin change fails loudly here.
 */
function parseBibTeX(text: string): ParsedEntry[] {
  const parsed = new Cite(text) as unknown as { data?: unknown };
  if (!Array.isArray(parsed.data)) throw new Error('citation-js returned no parsed data');
  return parsed.data as ParsedEntry[];
}

function entryFor(output: string, key: string): string {
  const entry = output.split('\n\n').find((block) => block.includes(`{${key},`));
  if (entry === undefined) throw new Error(`missing entry ${key}`);
  return entry;
}

describe('renderBibTeX', () => {
  it('returns an empty string for an empty library', () => {
    expect(renderBibTeX([])).toBe('');
  });

  it('is deterministic', () => {
    expect(renderBibTeX(fixture)).toBe(renderBibTeX(fixture));
  });

  it('writes one entry per item using the stored key and mapped type', () => {
    const output = renderBibTeX(fixture);

    expect(output).toContain('@article{ioannidis2005why,');
    expect(output).toContain('@inproceedings{vaswani2017attention,');
    expect(output).toContain('@misc{devlin2019bert,');
    expect(output).toContain('@incollection{garcia2018attention,');
    expect(output).toContain('@book{strunk1918elements,');
    expect(output).toContain('@techreport{anon2024state,');
    // The key comes from `citation-key`, never the internal source id.
    expect(output).not.toContain('@article{src-journal,');
  });

  it('writes the journal fields with a case-protected title and a range', () => {
    const entry = entryFor(renderBibTeX(fixture), 'ioannidis2005why');

    expect(entry).toContain('author = {Ioannidis, John P. A.},');
    expect(entry).toContain('title = {{Why Most Published Research Findings Are False}},');
    expect(entry).toContain('journal = {PLoS Medicine},');
    expect(entry).toContain('year = {2005},');
    expect(entry).toContain('volume = {2},');
    expect(entry).toContain('number = {8},');
    expect(entry).toContain('pages = {e124},');
    expect(entry).toContain('doi = {10.1371/journal.pmed.0020124},');
    expect(entry).toContain(
      'url = {https://journals.plos.org/plosmedicine/article?id=10.1371/journal.pmed.0020124},',
    );
  });

  it('writes booktitle for conference and chapter entries', () => {
    const output = renderBibTeX(fixture);
    const conference = entryFor(output, 'vaswani2017attention');
    const chapter = entryFor(output, 'garcia2018attention');

    expect(conference).toContain(
      'booktitle = {Advances in Neural Information Processing Systems},',
    );
    expect(conference).toContain('pages = {5998--6008},');
    expect(chapter).toContain('booktitle = {Handbook of Cognitive Science},');
    expect(chapter).toContain('editor = {Smith, Jane},');
    expect(chapter).toContain('pages = {45--67},');
  });

  it('writes an arXiv note for a preprint and keeps DOI underscores verbatim', () => {
    const output = renderBibTeX(fixture);
    const preprint = entryFor(output, 'devlin2019bert');
    const book = entryFor(output, 'strunk1918elements');

    expect(preprint).toContain(
      'title = {{BERT: Pre-training of Deep Bidirectional Transformers}},',
    );
    expect(preprint).toContain('note = {arXiv preprint arXiv:1810.04805},');
    expect(book).toContain('doi = {10.1000/strunk_1918},');
    expect(book).toContain('publisher = {Harcourt},');
    expect(book).toContain('address = {New York},');
  });

  it('omits empty fields instead of writing an empty value', () => {
    const output = renderBibTeX([{ id: 'bare', type: 'other', title: '   ', author: [] }]);

    expect(output).toBe('@misc{bare}\n');
    expect(output).not.toContain('author = {}');
    expect(output).not.toContain('title = {}');
  });

  it('escapes LaTeX specials but leaves accented UTF-8 untouched', () => {
    const output = renderBibTeX([
      {
        id: 'escaped',
        type: 'article-journal',
        title: 'Noise & Signal in 50% of Models',
        author: [{ family: 'Müller', given: 'Jürgen' }],
        issued: { year: 2020 },
      },
    ]);

    expect(output).toContain('title = {{Noise \\& Signal in 50\\% of Models}},');
    expect(output).toContain('author = {Müller, Jürgen},');
    expect(output).not.toContain("M\\'uller");
  });

  it('falls back to the internal id when no citation-key is passed', () => {
    const output = renderBibTeX([{ id: 'internal-id', type: 'book', title: 'A Book' }]);

    expect(output).toContain('@book{internal-id,');
  });
});

describe('BibTeX round trip', () => {
  it('preserves authors, title case, year, DOI and pages for every item', () => {
    const parsed = parseBibTeX(renderBibTeX(fixture));
    expect(parsed).toHaveLength(fixture.length);

    const byKey = new Map(parsed.map((entry) => [entry['citation-key'], entry]));

    for (const item of fixture) {
      const entry = byKey.get(item['citation-key']);
      if (entry === undefined) throw new Error(`citation-js lost ${item['citation-key']}`);

      expect(entry.title).toBe(item.title);
      expect(entry.issued?.['date-parts']?.[0]?.[0]).toBe(item.issued?.['date-parts']?.[0]?.[0]);
      expect(entry.DOI).toBe(item.DOI);
      expect(entry.page).toBe(item.page);

      if (item.author === undefined) {
        expect(entry.author).toBeUndefined();
      } else {
        expect(entry.author).toHaveLength(item.author.length);
        item.author.forEach((name, index) => {
          expect(entry.author?.[index]).toMatchObject({
            family: name.family,
            given: name.given,
          });
        });
      }
    }
  });

  it('keeps UTF-8 names byte-for-byte', () => {
    const decoded = new TextDecoder('utf-8').decode(
      new TextEncoder().encode(renderBibTeX(fixture)),
    );
    expect(decoded).toBe(renderBibTeX(fixture));
    expect(decoded).toContain('García, Ana');
  });

  it('collapses line breaks and control characters in field values', () => {
    const output = renderBibTeX([
      {
        id: 'broken',
        'citation-key': 'doe2020broken',
        type: 'article-journal',
        title: 'A title\nthat spans\r\n two lines',
        author: [{ family: 'Doe\nJane', given: 'A.\tB.' }],
        'container-title': 'Journal\u0000of\u2028Tests',
      },
    ]);

    expect(output).toContain('title = {{A title that spans two lines}}');
    expect(output).toContain('author = {Doe Jane, A. B.}');
    expect(output).toContain('journal = {Journal of Tests}');
    // One field declaration per line, so the entry parses without a stray brace.
    for (const line of output.split('\n')) {
      expect(line).toMatch(/^(?:@|}| {2}[a-z]+ = \{.*\},?$|$)/);
    }
  });
});

describe('citeKey', () => {
  const article: CslItem = {
    id: 'vaswani2017',
    type: 'article-journal',
    title: 'Attention Is All You Need',
    author: [
      { family: 'Vaswani', given: 'Ashish' },
      { family: 'Shazeer', given: 'Noam' },
    ],
    issued: { 'date-parts': [[2017]] },
    'container-title': 'Advances in Neural Information Processing Systems',
    volume: '30',
    page: '5998-6008',
    DOI: '10.5555/3295222.3295349',
  };

  const book: CslItem = {
    type: 'book',
    title: 'The Elements of Style',
    author: [{ family: 'Strunk', given: 'William' }],
    issued: { 'date-parts': [[1918]] },
    publisher: 'Harcourt',
    'publisher-place': 'New York',
  };

  it('builds firstAuthorYearFirstWord and skips stopwords', () => {
    expect(citeKey(article)).toBe('vaswani2017attention');
    expect(citeKey(book)).toBe('strunk1918elements');
  });

  it('falls back when metadata is missing', () => {
    expect(citeKey({ type: 'other' })).toBe('anonnduntitled');
  });
});
