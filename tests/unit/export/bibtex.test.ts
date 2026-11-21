import { describe, expect, it } from 'vitest';
import { citeKey } from '../../../src/lib/csl/citeKey';
import type { CslItem } from '../../../src/lib/csl/types';
import { toBibTeX } from '../../../src/lib/export/bibtex';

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

describe('citeKey', () => {
  it('builds firstAuthorYearFirstWord and skips stopwords', () => {
    expect(citeKey(article)).toBe('vaswani2017attention');
    expect(citeKey(book)).toBe('strunk1918elements');
  });

  it('falls back when metadata is missing', () => {
    expect(citeKey({ type: 'other' })).toBe('anonnduntitled');
  });
});

describe('toBibTeX', () => {
  const output = toBibTeX(article);

  it('maps the CSL type and writes stable fields', () => {
    expect(output).toContain('@article{vaswani2017attention,');
    expect(output).toContain('author = {Vaswani, Ashish and Shazeer, Noam},');
    expect(output).toContain('title = {Attention Is All You Need},');
    expect(output).toContain('journal = {Advances in Neural Information Processing Systems},');
    expect(output).toContain('year = {2017},');
    expect(output).toContain('pages = {5998--6008},');
  });

  it('escapes LaTeX special characters', () => {
    const escaped = toBibTeX({
      type: 'article-journal',
      title: 'Noise & Signal in 50% of Models',
      author: [{ family: 'Doe', given: 'Jane' }],
      issued: { year: 2020 },
    });

    expect(escaped).toContain('Noise \\& Signal in 50\\% of Models');
  });

  it('maps other CSL types', () => {
    expect(toBibTeX(book)).toContain('@book{strunk1918elements,');
    expect(toBibTeX({ ...book, type: 'paper-conference' })).toContain('@inproceedings{');
  });
});
