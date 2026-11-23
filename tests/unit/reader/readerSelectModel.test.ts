import { describe, expect, it } from 'vitest';
import {
  chooserSubtitle,
  emptyProjectMessage,
  filterReaderPapers,
  papersNotInProject,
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

describe('chooserSubtitle', () => {
  it('names the project scope, trimming blank padding', () => {
    expect(chooserSubtitle('  Thesis  ')).toBe(
      'Papers in Thesis. Import one, or add one you already have.',
    );
  });

  it('uses the all-papers sentence for no project or a blank name', () => {
    const all = 'Showing every paper. Choose a project to narrow this list.';
    for (const name of [null, '', '   ']) {
      expect(chooserSubtitle(name)).toBe(all);
    }
  });
});

describe('emptyProjectMessage', () => {
  it('names the project, trimming blank padding', () => {
    expect(emptyProjectMessage('Thesis')).toBe('No papers in Thesis yet.');
    expect(emptyProjectMessage('  Thesis  ')).toBe('No papers in Thesis yet.');
  });

  it('falls back to "this project" for a blank name', () => {
    expect(emptyProjectMessage('')).toBe('No papers in this project yet.');
    expect(emptyProjectMessage('   ')).toBe('No papers in this project yet.');
  });
});

describe('papersNotInProject', () => {
  const rows = [{ id: 'shared' }, { id: 'only-a' }, { id: 'only-b' }, { id: 'only-a' }];

  it('drops shared ids and keeps the input order', () => {
    expect(papersNotInProject(rows, new Set(['shared']))).toEqual([
      { id: 'only-a' },
      { id: 'only-b' },
      { id: 'only-a' },
    ]);
  });

  it('keeps duplicates and does not mutate the input', () => {
    const before = rows.map((row) => row.id);
    const result = papersNotInProject(rows, new Set(['only-b']));
    expect(result).toEqual([{ id: 'shared' }, { id: 'only-a' }, { id: 'only-a' }]);
    expect(rows.map((row) => row.id)).toEqual(before);
    expect(result[0]).toBe(rows[0]);
  });

  it('handles empty inputs', () => {
    expect(papersNotInProject([], new Set())).toEqual([]);
    expect(papersNotInProject(rows, new Set())).toEqual(rows);
    expect(papersNotInProject([], new Set(['shared']))).toEqual([]);
  });
});
