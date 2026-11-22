import { describe, expect, it } from 'vitest';
import {
  filterReaderPapers,
  type ReaderPaper,
} from '../../../src/features/reader/readerSelectModel';

function paper(overrides: Partial<ReaderPaper> = {}): ReaderPaper {
  return {
    id: 'src-1',
    title: 'Attention Is All You Need',
    authors: ['Ashish Vaswani', 'Noam Shazeer'],
    year: 2017,
    ...overrides,
  };
}

describe('filterReaderPapers', () => {
  const papers = [
    paper(),
    paper({
      id: 'src-2',
      title: 'The Unreasonable Effectiveness of Data',
      authors: ['Alon Halevy'],
      year: 2009,
    }),
    paper({
      id: 'src-3',
      title: 'Sparse Routing in Transformer Language Models',
      authors: ['Ada Okafor'],
      year: null,
    }),
  ];

  it('matches the title case-insensitively and ignores surrounding space', () => {
    expect(filterReaderPapers(papers, '  attention ').map((entry) => entry.id)).toEqual(['src-1']);
    expect(filterReaderPapers(papers, 'TRANSFORMER').map((entry) => entry.id)).toEqual(['src-3']);
  });

  it('matches the first author only', () => {
    expect(filterReaderPapers(papers, 'vaswani').map((entry) => entry.id)).toEqual(['src-1']);
    expect(filterReaderPapers(papers, 'shazeer')).toEqual([]);
  });

  it('matches the year and returns every paper for a blank query', () => {
    expect(filterReaderPapers(papers, '2009').map((entry) => entry.id)).toEqual(['src-2']);
    expect(filterReaderPapers(papers, '   ').map((entry) => entry.id)).toEqual([
      'src-1',
      'src-2',
      'src-3',
    ]);
  });

  it('returns no papers when nothing matches and keeps the input intact', () => {
    const before = papers.map((entry) => entry.id);
    expect(filterReaderPapers(papers, 'no such paper')).toEqual([]);
    expect(papers.map((entry) => entry.id)).toEqual(before);
  });
});
