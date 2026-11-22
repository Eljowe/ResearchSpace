import { describe, expect, it } from 'vitest';
import { groupNoteBacklinks } from '../../../src/features/notes/backlinksModel';
import type { CitationSource } from '../../../src/features/notes/citationPickerModel';
import type { NoteRefRecord } from '../../../src/services/contracts';

const SOURCES: CitationSource[] = [
  {
    id: 'src-001',
    citeKey: 'okafor2024sparse',
    title: 'Sparse Routing in Transformer Language Models',
    authors: ['Mira Okafor', 'Tomas Lindqvist'],
    year: 2024,
  },
  {
    id: 'src-002',
    citeKey: 'vaswani2017attention',
    title: 'Attention Is All You Need',
    authors: ['Ashish Vaswani'],
    year: 2017,
  },
];

function ref(
  overrides: Pick<NoteRefRecord, 'id' | 'sourceId' | 'citeKey'> & Partial<NoteRefRecord>,
): NoteRefRecord {
  return {
    noteId: 'note-1',
    locator: null,
    quote: null,
    page: null,
    anchorId: null,
    createdAt: '2026-11-21T10:00:00.000Z',
    anchor: null,
    ...overrides,
  };
}

describe('groupNoteBacklinks', () => {
  it('groups refs by paper, counts passages and keeps the first passage ref', () => {
    const groups = groupNoteBacklinks(
      [
        ref({ id: 'ref-a1', sourceId: 'src-001', citeKey: 'okafor2024sparse' }),
        ref({
          id: 'ref-a2',
          sourceId: 'src-001',
          citeKey: 'okafor2024sparse',
          locator: 'p. 4',
          quote: 'p. 4',
        }),
        ref({
          id: 'ref-b1',
          sourceId: 'src-002',
          citeKey: 'vaswani2017attention',
        }),
        ref({
          id: 'ref-a3',
          sourceId: 'src-001',
          citeKey: 'okafor2024sparse',
          locator: 'p. 8',
          quote: 'p. 8',
        }),
      ],
      SOURCES,
    );

    expect(groups.map((group) => group.sourceId)).toEqual(['src-001', 'src-002']);
    expect(groups[0]).toMatchObject({
      citeKey: 'okafor2024sparse',
      title: 'Sparse Routing in Transformer Language Models',
      authors: ['Mira Okafor', 'Tomas Lindqvist'],
      year: 2024,
      refCount: 3,
      passageCount: 2,
      passageRefId: 'ref-a2',
    });
    expect(groups[1]).toMatchObject({
      citeKey: 'vaswani2017attention',
      refCount: 1,
      passageCount: 0,
      passageRefId: null,
    });
  });

  it('keeps a missing library paper labelled by its cite key', () => {
    const groups = groupNoteBacklinks(
      [ref({ id: 'ref-c1', sourceId: 'src-missing', citeKey: 'unknown2020key' })],
      SOURCES,
    );

    expect(groups).toEqual([
      {
        sourceId: 'src-missing',
        citeKey: 'unknown2020key',
        title: 'unknown2020key',
        authors: [],
        year: null,
        refCount: 1,
        passageCount: 0,
        passageRefId: null,
      },
    ]);
  });

  it('returns no groups for a note with no refs', () => {
    expect(groupNoteBacklinks([], SOURCES)).toEqual([]);
  });
});
