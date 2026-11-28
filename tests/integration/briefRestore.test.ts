/**
 * A stored brief from an older prompt version survives the restore path
 * (TASK BL-BRIEF-13).
 *
 * The reader loads the newest brief for a source through the browser store and
 * classifies it. An outdated record is still shown, its anchors, coverage and
 * body stay readable, and nothing writes over or deletes it until a newer
 * generation succeeds under a current prompt version.
 */

import { describe, expect, it } from 'vitest';
import { createMemoryRepository } from '../../src/db/memory';
import type { BriefCacheKey, BriefRecord } from '../../src/lib/db/types';
import { selectStoredBriefForRestore } from '../../src/lib/brief/restore';
import { createBrowserBriefStore } from '../../src/services/brief/persistence';
import { CURRENT_PROMPT_VERSIONS, PROMPT_VERSION } from '../../src/services/llm/prompts';
import { validBrief } from '../unit/brief/fixtures';

const SOURCE_ID = 'src-1';
const CONTENT_HASH = 'hash-current';

function record(overrides: Partial<BriefRecord> = {}): BriefRecord {
  return {
    id: 'brief-old',
    sourceId: SOURCE_ID,
    contentHash: CONTENT_HASH,
    promptVersion: 'brief@5',
    model: 'mock-document',
    brief: validBrief(),
    anchors: [
      {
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
      },
    ],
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
    createdAt: '2026-11-01T10:00:00.000Z',
    ...overrides,
  };
}

const identity = { contentHash: CONTENT_HASH, promptVersions: CURRENT_PROMPT_VERSIONS };

describe('restoring a brief from an older prompt version', () => {
  it('loads the old brief as outdated with its anchors and coverage intact', async () => {
    const old = record();
    const repository = createMemoryRepository({ sources: [], briefs: [old] });
    const store = createBrowserBriefStore(repository);

    const loaded = await store.load(SOURCE_ID);
    expect(loaded).not.toBeNull();
    if (loaded === null) throw new Error('expected a stored brief');

    const selection = selectStoredBriefForRestore(loaded, identity);
    expect(selection.status).toBe('outdated');
    if (selection.status === 'none') throw new Error('expected a stored brief');
    expect(selection.record.anchors).toEqual(old.anchors);
    expect(selection.record.coverage).toEqual(old.coverage);
    expect(selection.record.brief).toEqual(old.brief);
  });

  it('leaves the old row in place until a current generation is saved', async () => {
    const old = record();
    const repository = createMemoryRepository({ sources: [], briefs: [old] });
    const store = createBrowserBriefStore(repository);

    // Reading and classifying is the whole restore path; neither writes.
    await store.load(SOURCE_ID);
    expect(selectStoredBriefForRestore(await store.load(SOURCE_ID), identity).status).toBe(
      'outdated',
    );

    const oldKey: BriefCacheKey = {
      contentHash: old.contentHash,
      promptVersion: old.promptVersion,
      model: old.model,
    };
    const stillStored = await store.load(SOURCE_ID, oldKey);
    expect(stillStored).toEqual(old);
    expect((await store.list(SOURCE_ID)).map((entry) => entry.id)).toEqual([old.id]);

    // A successful generation under the current prompt writes a second row.
    const fresh = record({
      id: '',
      promptVersion: PROMPT_VERSION,
      createdAt: '2026-11-21T10:00:00.000Z',
    });
    await store.save(fresh);

    const rows = await store.list(SOURCE_ID);
    expect(rows.map((entry) => entry.promptVersion)).toEqual([PROMPT_VERSION, 'brief@5']);
    // The old record is untouched: same id, anchors and coverage.
    const previous = rows.find((entry) => entry.promptVersion === 'brief@5');
    expect(previous).toEqual(old);

    const newest = await store.load(SOURCE_ID);
    expect(newest).not.toBeNull();
    if (newest === null) throw new Error('expected a stored brief');
    expect(selectStoredBriefForRestore(newest, identity).status).toBe('current');
  });
});
