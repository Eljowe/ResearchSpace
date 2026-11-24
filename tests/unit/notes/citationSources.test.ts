import { describe, expect, it } from 'vitest';
import { citationSourceFromRow, citationSourceFromSource } from '../../../src/features/notes/api';
import { unknownKeys } from '../../../src/features/notes/citationPickerModel';
import { noteRefSourceFor } from '../../../src/lib/anchor/noteRef';
import type { Source } from '../../../src/lib/db/types';
import type { SourceListRow } from '../../../src/services/contracts';

const ROW: SourceListRow = {
  id: 'src-001',
  title: 'Sparse Routing in Transformer Language Models',
  authors: 'Mira Okafor; Tomas Lindqvist',
  year: 2024,
  container: 'Transactions on Machine Learning Research',
  abstract: null,
  url: null,
  readingStatus: 'read',
  citeKey: 'stored2024key',
  tags: ['routing'],
  metadataIncomplete: false,
  addedAt: '2026-10-02T09:14:00.000Z',
  lastReadAt: null,
};

const SOURCE: Source = {
  id: 'src-001',
  title: 'Sparse Routing in Transformer Language Models',
  authors: ['Mira Okafor', 'Tomas Lindqvist'],
  year: 2024,
  venue: 'Transactions on Machine Learning Research',
  status: 'read',
  tags: ['routing'],
  kind: 'pdf',
  addedAt: '2026-10-02T09:14:00.000Z',
};

describe('citation sources', () => {
  it('takes the stored cite key from a desktop library row', () => {
    expect(citationSourceFromRow(ROW)).toEqual({
      id: 'src-001',
      citeKey: 'stored2024key',
      title: 'Sparse Routing in Transformer Language Models',
      authors: ['Mira Okafor', 'Tomas Lindqvist'],
      year: 2024,
    });
  });

  it('splits an empty author column into no authors', () => {
    expect(citationSourceFromRow({ ...ROW, authors: '' }).authors).toEqual([]);
  });

  it('derives the browser key once, never from the row id', () => {
    const citation = citationSourceFromSource(SOURCE);

    expect(citation.citeKey).toBe(noteRefSourceFor(SOURCE).citeKey);
    expect(citation.citeKey).not.toBe(SOURCE.id);
    expect(citation.authors).toEqual(SOURCE.authors);
  });

  it('does not flag a cited stored key as missing, but does flag an unknown one', () => {
    const sources = [citationSourceFromRow(ROW)];

    expect(unknownKeys('See [@stored2024key].', sources)).toEqual([]);
    expect(unknownKeys('See [@stored2024key] and [@missing2020].', sources)).toEqual([
      'missing2020',
    ]);
  });
});
