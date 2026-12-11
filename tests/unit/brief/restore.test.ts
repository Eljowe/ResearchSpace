/**
 * The reader's restore decision for a stored brief (TASK BL-BRIEF-13).
 *
 * A record is current only when it was written from the same text and from a
 * prompt family this build still writes. Anything else is outdated but kept:
 * the pane shows it read-only instead of replacing it with an empty brief.
 */

import { describe, expect, it } from 'vitest';
import type { BriefRecord } from '../../../src/lib/db/types';
import { selectStoredBriefForRestore } from '../../../src/lib/brief/restore';
import {
  CURRENT_PROMPT_VERSIONS,
  LOCAL_PROMPT_VERSION,
  LONG_PROMPT_VERSION,
  PROMPT_VERSION,
} from '../../../src/services/llm/prompts';
import { validBrief } from './fixtures';

const CONTENT_HASH = 'hash-current';

function stored(overrides: Partial<BriefRecord> = {}): BriefRecord {
  return {
    id: 'brief-1',
    sourceId: 'src-1',
    contentHash: CONTENT_HASH,
    promptVersion: PROMPT_VERSION,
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
    createdAt: '2026-11-21T10:00:00.000Z',
    ...overrides,
  };
}

const identity = { contentHash: CONTENT_HASH, promptVersions: CURRENT_PROMPT_VERSIONS };

interface StatusCase {
  name: string;
  record: BriefRecord | null;
  expectedStatus: 'none' | 'current' | 'outdated';
}

const cases: StatusCase[] = [
  { name: 'no stored brief is none', record: null, expectedStatus: 'none' },
  {
    name: 'the standard family at the current version is current',
    record: stored({ promptVersion: PROMPT_VERSION }),
    expectedStatus: 'current',
  },
  {
    name: 'the local family at the current version is current',
    record: stored({ promptVersion: LOCAL_PROMPT_VERSION }),
    expectedStatus: 'current',
  },
  {
    name: 'a long-mode brief saved as brief-long@3 is current',
    record: stored({ promptVersion: LONG_PROMPT_VERSION }),
    expectedStatus: 'current',
  },
  {
    name: 'a cache hit under a current family is current whatever its model',
    record: stored({ promptVersion: PROMPT_VERSION, model: 'anthropic/claude-x' }),
    expectedStatus: 'current',
  },
  {
    name: 'a different content hash is outdated',
    record: stored({ contentHash: 'hash-earlier' }),
    expectedStatus: 'outdated',
  },
  {
    name: 'brief@5 predates the current prompts and is outdated',
    record: stored({ promptVersion: 'brief@5' }),
    expectedStatus: 'outdated',
  },
  {
    name: 'brief-local@2 predates the local profile and is outdated',
    record: stored({ promptVersion: 'brief-local@2' }),
    expectedStatus: 'outdated',
  },
  {
    name: 'brief-long@1 predates the long profile and is outdated',
    record: stored({ promptVersion: 'brief-long@1' }),
    expectedStatus: 'outdated',
  },
  {
    name: 'an unknown family is outdated even with matching text',
    record: stored({ promptVersion: 'brief-experimental@1' }),
    expectedStatus: 'outdated',
  },
];

describe('selectStoredBriefForRestore', () => {
  it('names the prompt versions this build writes', () => {
    expect(CURRENT_PROMPT_VERSIONS).toEqual([
      PROMPT_VERSION,
      LOCAL_PROMPT_VERSION,
      LONG_PROMPT_VERSION,
    ]);
  });

  it.each(cases)('$name', ({ record, expectedStatus }) => {
    const selection = selectStoredBriefForRestore(record, identity);
    expect(selection.status).toBe(expectedStatus);
    if (record !== null) {
      expect(selection.status === 'none' ? null : selection.record).toBe(record);
    }
  });

  it('returns the stored record untouched so anchors and coverage survive', () => {
    const record = stored({ promptVersion: 'brief@5' });
    const selection = selectStoredBriefForRestore(record, identity);

    expect(selection.status).toBe('outdated');
    if (selection.status === 'none') throw new Error('expected a record');
    expect(selection.record.anchors).toEqual(record.anchors);
    expect(selection.record.coverage).toEqual(record.coverage);
  });

  it('is outdated when the identity has no prompt versions to offer', () => {
    const selection = selectStoredBriefForRestore(stored(), {
      contentHash: CONTENT_HASH,
      promptVersions: [],
    });
    expect(selection.status).toBe('outdated');
  });
});
