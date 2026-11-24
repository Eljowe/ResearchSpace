import { beforeEach, describe, expect, it } from 'vitest';
import { createMemoryRepository } from '../../src/db/memory';
import type { Source } from '../../src/lib/db/types';
import { scanDuplicates } from '../../src/services/duplicates';
import { mergeDuplicateInBrowser, resetBrowserMerges } from '../../src/services/merge';

/**
 * Browser duplicate scan (TASKS M1-03).
 *
 * Node runs the browser branch because `isTauriRuntime()` is false, so the scan
 * reads the memory repository and groups it by DOI: there is no byte store to
 * group by hash.
 */

function source(id: string, title: string, doi: string | null): Source {
  return {
    id,
    title,
    authors: ['Author, Test'],
    year: 2024,
    venue: 'Journal',
    status: 'read',
    tags: [],
    kind: 'pdf',
    addedAt: '2026-11-01T10:00:00.000Z',
    doi,
  };
}

function repositoryWith(sources: Source[]): ReturnType<typeof createMemoryRepository> {
  return createMemoryRepository({
    sources,
    notes: [],
    annotations: [],
    boardNodes: [],
    boardEdges: [],
  });
}

beforeEach(() => {
  resetBrowserMerges();
});

describe('scanDuplicates in a plain browser', () => {
  it('groups a shared DOI spelled differently and reports the normalised key', async () => {
    const repository = repositoryWith([
      source('src-upper', 'Upper spelling', '10.1000/ABC'),
      source('src-padded', 'Padded spelling', ' 10.1000/abc '),
    ]);

    const groups = await scanDuplicates({ repository });

    expect(groups).toHaveLength(1);
    expect(groups[0]?.kind).toBe('same-doi');
    expect(groups[0]?.key).toBe('10.1000/abc');
    expect(groups[0]?.rows.map((row) => row.id)).toEqual(['src-upper', 'src-padded']);
  });

  it('skips a row merged away in this session', async () => {
    const repository = repositoryWith([
      source('src-keep', 'Keep me', '10.5555/dupe'),
      source('src-absorb', 'Absorb me', '10.5555/DUPE'),
    ]);

    expect(await scanDuplicates({ repository })).toHaveLength(1);

    await mergeDuplicateInBrowser('src-keep', 'src-absorb', {
      repository,
      readTags: () => [],
      writeTags: () => Promise.resolve(),
    });

    expect(await scanDuplicates({ repository })).toEqual([]);
  });

  it('honours an injected hidden set without a merge', async () => {
    const repository = repositoryWith([
      source('src-keep', 'Keep me', '10.5555/dupe'),
      source('src-absorb', 'Absorb me', '10.5555/dupe'),
    ]);

    expect(await scanDuplicates({ repository, hiddenIds: new Set(['src-absorb']) })).toEqual([]);
  });

  it('reports no groups for the seeded library alone', async () => {
    expect(await scanDuplicates({ repository: createMemoryRepository() })).toEqual([]);
  });

  it('reports nothing for rows without a DOI even when the titles match', async () => {
    const repository = repositoryWith([
      source('src-a', 'The Same Paper', null),
      source('src-b', 'The Same Paper', null),
    ]);

    expect(await scanDuplicates({ repository })).toEqual([]);
  });
});
