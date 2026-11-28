import { describe, expect, it } from 'vitest';
import { createMemoryRepository } from '../../../src/db/memory';
import type { BriefCacheKey, BriefRecord, Source } from '../../../src/lib/db/types';
import type { ClaimAnchor } from '../../../src/lib/brief/coverage';
import { createBrowserBriefStore, sameCacheKey } from '../../../src/services/brief/persistence';
import { validBrief } from './fixtures';

const SOURCE: Source = {
  id: 'src-1',
  title: 'A paper',
  authors: ['Doe, Jane'],
  year: 2024,
  venue: 'A venue',
  status: 'read',
  tags: [],
  kind: 'pdf',
  addedAt: '2026-11-21T10:00:00.000Z',
};

const KEY: BriefCacheKey = {
  contentHash: 'hash-a',
  promptVersion: 'brief@1',
  model: 'mock-document',
};

function anchor(): ClaimAnchor {
  return {
    claimId: 'c1',
    sectionId: 's1',
    quoteIndex: 0,
    quote: 'We use sparse routing with a top two policy',
    page: 2,
    rects: [{ page: 2, x: 72, y: 100, w: 220, h: 12 }],
    prefix: 'we show that ',
    suffix: ' today',
    charStart: 10,
    charEnd: 49,
    method: 'exact',
    confidence: 1,
  };
}

function record(overrides: Partial<BriefRecord> = {}): BriefRecord {
  return {
    id: '',
    sourceId: SOURCE.id,
    contentHash: KEY.contentHash,
    promptVersion: KEY.promptVersion,
    model: KEY.model,
    provider: 'mock',
    brief: validBrief(),
    anchors: [anchor()],
    coverage: {
      resolvedClaims: 3,
      totalClaims: 3,
      coverage: 1,
      exactQuotes: 3,
      fuzzyQuotes: 0,
      orphanQuotes: 0,
    },
    usage: { inputTokens: 100, outputTokens: 50 },
    attempts: 1,
    createdAt: '2026-11-21T10:00:00.000Z',
    ...overrides,
  };
}

function browserStore() {
  const repository = createMemoryRepository({ sources: [SOURCE] });
  return createBrowserBriefStore(repository);
}

describe('browser brief store', () => {
  it('round-trips a record through load, save and list', async () => {
    const store = browserStore();

    const saved = await store.save(record());
    expect(saved.id).not.toBe('');
    expect(saved.provider).toBe('mock');

    expect(await store.load(SOURCE.id)).toEqual(saved);
    expect(await store.load(SOURCE.id, KEY)).toEqual(saved);
    expect(await store.list()).toEqual([saved]);
    expect(await store.list(SOURCE.id)).toEqual([saved]);
  });

  it('replaces the row on the same cache triple and never returns a miss as a hit', async () => {
    const store = browserStore();

    const first = await store.save(record());
    const second = await store.save(
      record({ attempts: 2, usage: { inputTokens: 300, outputTokens: 90 } }),
    );

    expect(second.id).toBe(first.id);
    expect(second.attempts).toBe(2);
    expect(await store.list(SOURCE.id)).toHaveLength(1);
    expect(await store.load(SOURCE.id)).toEqual(second);

    expect(await store.load(SOURCE.id, { ...KEY, model: 'another-model' })).toBeNull();
    expect(await store.load(SOURCE.id, { ...KEY, contentHash: 'hash-b' })).toBeNull();
  });

  it('applies the cache rule on all three identity fields', () => {
    const stored = record();

    expect(sameCacheKey(stored, KEY)).toBe(true);
    expect(sameCacheKey(stored, { ...KEY, contentHash: 'hash-b' })).toBe(false);
    expect(sameCacheKey(stored, { ...KEY, promptVersion: 'brief@3' })).toBe(false);
    expect(sameCacheKey(stored, { ...KEY, model: 'another-model' })).toBe(false);
  });
});
