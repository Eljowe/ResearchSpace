import { describe, expect, it } from 'vitest';
import type { CslItem } from '../../../src/lib/csl/types';
import { formatApa } from '../../../src/lib/export/apa';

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

describe('formatApa', () => {
  it('formats a journal article with volume, pages and DOI', () => {
    expect(formatApa(article)).toBe(
      'Vaswani, A., & Shazeer, N. (2017). Attention Is All You Need. ' +
        'Advances in Neural Information Processing Systems, 30, 5998\u20136008. ' +
        'https://doi.org/10.5555/3295222.3295349',
    );
  });

  it('formats a book without an author date', () => {
    expect(formatApa(book)).toContain('Strunk, W. (1918).');
    expect(formatApa(book)).toContain('New York: Harcourt.');
  });

  it('writes n.d. and a bare URL for an anonymous webpage', () => {
    expect(formatApa({ type: 'webpage', title: 'Field notes', URL: 'https://example.com' })).toBe(
      '(n.d.). Field notes. https://example.com',
    );
  });
});
