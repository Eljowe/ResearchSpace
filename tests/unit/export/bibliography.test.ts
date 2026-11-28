import { describe, expect, it } from 'vitest';
import type { CslItem } from '../../../src/lib/csl/types';
import { renderBibliography, type StyleId } from '../../../src/lib/export/bibliography';
import { toCitationJsInput } from '../../../src/lib/export/csl';

const JOURNAL_DOI = '10.1371/journal.pmed.0020124';

const fixture: CslItem[] = [
  {
    id: 'ioannidis2005',
    type: 'article-journal',
    title: 'Why most published research findings are false',
    author: [{ family: 'Ioannidis', given: 'John P. A.' }],
    issued: { 'date-parts': [[2005]] },
    'container-title': 'PLoS Medicine',
    volume: '2',
    issue: '8',
    page: 'e124',
    DOI: JOURNAL_DOI,
  },
  {
    id: 'vaswani2017',
    type: 'paper-conference',
    title: 'Attention is all you need',
    author: [{ family: 'Vaswani', given: 'Ashish' }],
    issued: { 'date-parts': [[2017]] },
    'container-title': 'Advances in Neural Information Processing Systems',
    page: '5998-6008',
  },
  {
    id: 'devlin2019',
    type: 'article',
    title: 'BERT: Pre-training of deep bidirectional transformers',
    author: [{ family: 'Devlin', given: 'Jacob' }],
    issued: { 'date-parts': [[2019]] },
    'container-title': 'arXiv',
  },
  {
    id: 'waals2018',
    type: 'chapter',
    title: 'Attention and memory',
    author: [{ family: 'van der Waals', given: 'Johannes Diderik' }],
    editor: [{ family: 'Smith', given: 'Jane' }],
    issued: { 'date-parts': [[2018]] },
    'container-title': 'Handbook of Cognitive Science',
    publisher: 'Academic Press',
    'publisher-place': 'London',
    page: '45-67',
  },
  {
    id: 'anon2024',
    type: 'report',
    title: 'The state of AI report 2024',
    issued: { 'date-parts': [[2024]] },
    publisher: 'AI Index',
  },
  {
    id: 'lecun2022',
    type: 'article',
    title: 'A path towards autonomous machine intelligence',
    author: [{ family: 'LeCun', given: 'Yann' }],
    issued: { 'date-parts': [[2022]] },
    URL: 'https://openreview.net/forum?id=BZ5a1r-kVsf',
  },
];

const STYLE_IDS: StyleId[] = ['apa', 'chicago-author-date', 'chicago-notes', 'ieee', 'vancouver'];

function lines(output: string): string[] {
  return output.split('\n');
}

// citation-js initialises its CSL engine lazily and can exceed the 5 s default
// when the whole suite runs in parallel.
describe('renderBibliography', { timeout: 30_000 }, () => {
  it('returns an empty string for an empty library', () => {
    for (const style of STYLE_IDS) expect(renderBibliography([], style)).toBe('');
  });

  it.each(STYLE_IDS)('renders exactly one line per item in %s', (style) => {
    const output = renderBibliography(fixture, style);

    expect(lines(output)).toHaveLength(fixture.length);
    for (const line of lines(output)) expect(line.trim().length).toBeGreaterThan(0);
    expect(output).not.toMatch(/<[a-z][^>]*>/i);
  });

  it.each(STYLE_IDS)('renders the no-author item by title in %s', (style) => {
    const output = renderBibliography(fixture, style).toLowerCase();
    expect(output).toContain('the state of ai report 2024');
  });

  it.each(STYLE_IDS)('is byte-identical across calls in %s', (style) => {
    expect(renderBibliography(fixture, style)).toBe(renderBibliography(fixture, style));
  });

  it('renders APA 7 with initials, alphabetical sorting and a plain title', () => {
    const apa = renderBibliography(fixture, 'apa');

    expect(apa).toContain('Ioannidis, J. P. A. (2005).');
    expect(apa).toContain('Why most published research findings are false.');
    expect(apa).toContain('van der Waals, J. D. (2018).');
    // Authors sort alphabetically, so Devlin precedes Ioannidis.
    expect(lines(apa)[0]).toMatch(/^Devlin, J\. \(2019\)\./);
  });

  it('renders Chicago author-date with the author year and title casing', () => {
    const chicago = renderBibliography(fixture, 'chicago-author-date');

    expect(chicago).toContain('Ioannidis, John P. A. 2005.');
    expect(chicago).toContain('“Why Most Published Research Findings Are False.”');
    expect(lines(chicago)[0]).toMatch(/^Devlin, Jacob\. 2019\./);
  });

  it('renders Chicago notes-bibliography without numbering', () => {
    const chicago = renderBibliography(fixture, 'chicago-notes');

    expect(chicago).toContain('PLoS Medicine 2, no. 8 (2005): e124.');
    expect(chicago).not.toMatch(/^\[?1[\].]\s/m);
  });

  it('numbers IEEE entries in citation order', () => {
    const ieee = renderBibliography(fixture, 'ieee');

    expect(lines(ieee)[0]).toMatch(/^\[1\] J\. P\. A\. Ioannidis/);
    expect(lines(ieee)[1]).toMatch(/^\[2\] A\. Vaswani/);
  });

  it('numbers Vancouver entries in citation order', () => {
    const vancouver = renderBibliography(fixture, 'vancouver');

    expect(lines(vancouver)[0]).toMatch(/^1\.\s+Ioannidis JPA\./);
    expect(lines(vancouver)[1]).toMatch(/^2\.\s+Vaswani A\./);
  });

  it('renders the journal DOI in the form each style uses', () => {
    const apa = renderBibliography(fixture, 'apa');
    const chicagoAuthorDate = renderBibliography(fixture, 'chicago-author-date');
    const chicagoNotes = renderBibliography(fixture, 'chicago-notes');
    const ieee = renderBibliography(fixture, 'ieee');
    const vancouver = renderBibliography(fixture, 'vancouver');

    // APA and both Chicago variants print the resolvable DOI URL.
    expect(apa).toContain(`https://doi.org/${JOURNAL_DOI}`);
    expect(chicagoAuthorDate).toContain(`https://doi.org/${JOURNAL_DOI}`);
    expect(chicagoNotes).toContain(`https://doi.org/${JOURNAL_DOI}`);
    // IEEE's own CSL macro prints `doi: <bare DOI>`; Vancouver's omits DOIs.
    expect(ieee).toContain(`doi: ${JOURNAL_DOI}`);
    expect(vancouver).not.toContain(JOURNAL_DOI);
  });
});

describe('toCitationJsInput', () => {
  it('normalises names, dates and a DOI URL', () => {
    const input = toCitationJsInput({
      id: ' ioannidis2005 ',
      type: 'other',
      title: '  Why most published research findings are false ',
      author: [
        { family: 'Ioannidis', given: 'John P. A.' },
        { literal: '  Consortium  ' },
        { family: '   ' },
      ],
      issued: { year: 2005 },
      DOI: 'https://doi.org/10.1371/journal.pmed.0020124',
    });

    expect(input).toMatchObject({
      id: 'ioannidis2005',
      type: 'document',
      title: 'Why most published research findings are false',
      author: [{ family: 'Ioannidis', given: 'John P. A.' }, { literal: 'Consortium' }],
    });
    expect(input.issued).toEqual({ 'date-parts': [[2005]] });
    expect(input.DOI).toBe(JOURNAL_DOI);
  });

  it('keeps date-parts and drops empty optional fields', () => {
    const input = toCitationJsInput({
      type: 'article-journal',
      issued: { 'date-parts': [[2020, 6, 12]] },
      volume: '',
      page: '  12-18 ',
    });

    expect(input.issued).toEqual({ 'date-parts': [[2020, 6, 12]] });
    expect(input.page).toBe('12-18');
    expect('volume' in input).toBe(false);
    expect('author' in input).toBe(false);
  });
});
