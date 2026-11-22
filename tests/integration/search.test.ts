import { describe, expect, it } from 'vitest';
import { groupSearchResults } from '../../src/features/search/searchModel';
import {
  commandResultSchemas,
  parseCommandResult,
  searchAllPayloadSchema,
  searchHitSchema,
  searchResultSchema,
  sourceBodySetPayloadSchema,
  sourceBodySetResultSchema,
  sourcesBackfillResultSchema,
} from '../../src/services/contracts';
import { searchAll, searchInBrowser } from '../../src/services/search';

describe('search contracts', () => {
  it('registers the command and its result schema', () => {
    expect(commandResultSchemas).toHaveProperty('search_all');
    expect(searchResultSchema.parse({ results: [] })).toEqual({ results: [] });
  });

  it('registers the body-index and backfill contracts', () => {
    expect(commandResultSchemas).toHaveProperty('source_fts_body_set');
    expect(commandResultSchemas).toHaveProperty('sources_fts_backfill');

    expect(sourceBodySetPayloadSchema.parse({ sourceId: 'src-1', text: '' })).toEqual({
      sourceId: 'src-1',
      text: '',
    });
    expect(sourceBodySetPayloadSchema.safeParse({ sourceId: '  ', text: 'x' }).success).toBe(false);
    expect(sourceBodySetPayloadSchema.safeParse({ sourceId: 'src-1', text: 1 }).success).toBe(
      false,
    );

    expect(sourceBodySetResultSchema.parse({ bytes: 0 })).toEqual({ bytes: 0 });
    expect(sourceBodySetResultSchema.safeParse({ bytes: -1 }).success).toBe(false);

    expect(sourcesBackfillResultSchema.parse({ updated: 2, skipped: 1, failed: 0 })).toEqual({
      updated: 2,
      skipped: 1,
      failed: 0,
    });
    expect(
      sourcesBackfillResultSchema.safeParse({ updated: 0, skipped: 0, failed: -1 }).success,
    ).toBe(false);
  });

  it('parses the query payload and clamps nothing silently', () => {
    expect(searchAllPayloadSchema.parse({ query: 'attention' })).toEqual({ query: 'attention' });
    expect(searchAllPayloadSchema.parse({ query: '', limit: 50 })).toEqual({
      query: '',
      limit: 50,
    });

    expect(searchAllPayloadSchema.safeParse({ query: 'x', limit: 0 }).success).toBe(false);
    expect(searchAllPayloadSchema.safeParse({ query: 'x', limit: 51 }).success).toBe(false);
    expect(searchAllPayloadSchema.safeParse({ query: 'x', limit: 1.5 }).success).toBe(false);
    expect(searchAllPayloadSchema.safeParse({ limit: 10 }).success).toBe(false);
  });

  it('parses a hit with a negative bm25 score', () => {
    const hit = searchHitSchema.parse({
      kind: 'source',
      id: 'src-1',
      title: 'Attention Is All You Need',
      snippet: '… self-[attention] …',
      score: -1.75,
    });
    expect(hit.kind).toBe('source');
    expect(hit.score).toBeLessThan(0);

    expect(searchHitSchema.safeParse({ ...hit, kind: 'paper' }).success).toBe(false);
    expect(searchHitSchema.safeParse({ ...hit, score: Number.POSITIVE_INFINITY }).success).toBe(
      false,
    );
  });

  it('round-trips a result through the shared parser', () => {
    const parsed = parseCommandResult(searchResultSchema, {
      results: [
        {
          kind: 'note',
          id: 'note-1',
          title: 'Attention notes',
          snippet: '[attention]',
          score: -0.5,
        },
      ],
      hasIndexedBody: true,
    });
    expect(parsed.results).toHaveLength(1);
    expect(parsed.hasIndexedBody).toBe(true);
  });
});

describe('browser search fallback', () => {
  it('scans titles, bodies, and tags case-insensitively', async () => {
    const response = await searchAll('ATTENTION');
    const ids = response.hits.map((hit) => hit.id);

    expect(ids).toContain('src-002');
    expect(ids).toContain('note-002');
    expect(response.hasIndexedBody).toBeUndefined();
  });

  it('marks the matched term in every snippet', () => {
    const hits = searchInBrowser({ query: 'routing' });

    expect(hits.length).toBeGreaterThan(0);
    expect(hits.every((hit) => hit.snippet.toLowerCase().includes('[routing]'))).toBe(true);
  });

  it('returns nothing for an empty or exotic query without throwing', async () => {
    expect((await searchAll('')).hits).toEqual([]);
    expect((await searchAll('   ')).hits).toEqual([]);
    expect((await searchAll('(')).hits).toEqual([]);
    expect(Array.isArray((await searchAll('AND OR NOT')).hits)).toBe(true);
    expect(() => searchInBrowser({ query: '"unterminated' })).not.toThrow();
  });

  it('honours the limit', async () => {
    const response = await searchAll('e', 1);
    expect(response.hits).toHaveLength(1);
  });
});

describe('result grouping', () => {
  it('groups sources and notes while preserving rank order inside each group', () => {
    const groups = groupSearchResults([
      { kind: 'source', id: 's1', title: 'One', snippet: '', score: -3 },
      { kind: 'note', id: 'n1', title: 'Note', snippet: '', score: -2 },
      { kind: 'source', id: 's2', title: 'Two', snippet: '', score: -1 },
    ]);

    expect(groups.sources.map((hit) => hit.id)).toEqual(['s1', 's2']);
    expect(groups.notes.map((hit) => hit.id)).toEqual(['n1']);
  });

  it('returns empty groups for no hits', () => {
    expect(groupSearchResults([])).toEqual({ sources: [], notes: [] });
  });
});
