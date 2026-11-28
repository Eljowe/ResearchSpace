/**
 * Brief persistence contracts and the Tauri store's IPC shape (TASKS
 * M2-08/M2-09).
 *
 * The desktop store calls `brief_save`, `brief_get` and `briefs_list`; this
 * suite drives them through the scripted IPC registry, so every payload is
 * parsed by the same zod contracts the app uses and the response is parsed
 * back into a `BriefRecord`.
 */

import { afterEach, describe, expect, it } from 'vitest';
import type { BriefRecord } from '../../src/lib/db/types';
import {
  briefGetPayloadSchema,
  briefGetResultSchema,
  briefRecordSchema,
  briefResultSchema,
  briefSavePayloadSchema,
  briefsListResultSchema,
  commandResultSchemas,
  resultSchemaFor,
} from '../../src/services/contracts';
import { createTauriBriefStore } from '../../src/services/brief/persistence';
import { registerCommand, resetCommandRegistry } from '../../src/services/ipcRegistry';
import { validBrief } from '../unit/brief/fixtures';

const STORED: BriefRecord = {
  id: 'brief-1',
  sourceId: 'src-1',
  contentHash: 'hash-a',
  promptVersion: 'brief@1',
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
  attempts: 2,
  createdAt: '2026-11-21T10:00:00.000Z',
};

const COMMANDS = ['brief_save', 'brief_get', 'briefs_list'] as const;

afterEach(() => {
  resetCommandRegistry();
});

describe('brief persistence contracts', () => {
  it('registers a result schema for every brief command', () => {
    for (const command of COMMANDS) {
      expect(resultSchemaFor(command), command).toBeDefined();
      expect(commandResultSchemas).toHaveProperty(command);
    }
  });

  it('parses a stored record and its three responses', () => {
    expect(briefRecordSchema.safeParse(STORED).success).toBe(true);
    expect(briefResultSchema.safeParse({ brief: STORED }).success).toBe(true);
    expect(briefGetResultSchema.safeParse({ brief: null }).success).toBe(true);
    expect(briefsListResultSchema.safeParse({ briefs: [STORED] }).success).toBe(true);
  });

  it('accepts a full cache triple and rejects a partial one', () => {
    expect(
      briefGetPayloadSchema.safeParse({
        sourceId: 'src-1',
        contentHash: 'hash-a',
        promptVersion: 'brief@1',
        model: 'mock-document',
      }).success,
    ).toBe(true);
    expect(briefGetPayloadSchema.safeParse({ sourceId: 'src-1' }).success).toBe(true);
    expect(
      briefGetPayloadSchema.safeParse({ sourceId: 'src-1', model: 'mock-document' }).success,
    ).toBe(false);
  });

  it('requires a serialised body in the save payload', () => {
    const payload = {
      sourceId: STORED.sourceId,
      contentHash: STORED.contentHash,
      promptVersion: STORED.promptVersion,
      model: STORED.model,
      briefJson: JSON.stringify(STORED.brief),
      anchors: STORED.anchors,
      coverage: STORED.coverage,
      usage: STORED.usage,
      attempts: STORED.attempts,
      createdAt: STORED.createdAt,
    };

    expect(briefSavePayloadSchema.safeParse(payload).success).toBe(true);
    expect(briefSavePayloadSchema.safeParse({ ...payload, briefJson: '' }).success).toBe(false);
  });
});

describe('tauri brief store', () => {
  it('sends the whole record and parses the stored brief back', async () => {
    let savedPayload: unknown;
    registerCommand('brief_save', (payload) => {
      savedPayload = payload;
      return { brief: STORED };
    });

    const returned = await createTauriBriefStore().save({
      ...STORED,
      id: '',
      provider: 'anthropic',
    });

    expect(returned).toEqual(STORED);
    const payload = savedPayload as Record<string, unknown>; // test-only shape probe
    expect(payload.provider).toBe('anthropic');
    expect(payload).toMatchObject({
      sourceId: STORED.sourceId,
      contentHash: STORED.contentHash,
      promptVersion: STORED.promptVersion,
      model: STORED.model,
      anchors: STORED.anchors,
      coverage: STORED.coverage,
      usage: STORED.usage,
      attempts: STORED.attempts,
      createdAt: STORED.createdAt,
    });
    expect(typeof payload.briefJson).toBe('string');
    expect(JSON.parse(payload.briefJson as string)).toEqual(STORED.brief);
  });

  it('sends a cache triple only for an exact lookup', async () => {
    const payloads: unknown[] = [];
    registerCommand('brief_get', (payload) => {
      payloads.push(payload);
      return { brief: STORED };
    });
    const store = createTauriBriefStore();

    expect(await store.load(STORED.sourceId)).toEqual(STORED);
    expect(await store.load(STORED.sourceId, STORED)).toEqual(STORED);

    expect(payloads[0]).toEqual({ sourceId: STORED.sourceId });
    expect(payloads[1]).toMatchObject({
      sourceId: STORED.sourceId,
      contentHash: STORED.contentHash,
      promptVersion: STORED.promptVersion,
      model: STORED.model,
    });
  });

  it('lists through briefs_list with and without a source id', async () => {
    const payloads: unknown[] = [];
    registerCommand('briefs_list', (payload) => {
      payloads.push(payload);
      return { briefs: [STORED] };
    });
    const store = createTauriBriefStore();

    expect(await store.list()).toEqual([STORED]);
    expect(await store.list(STORED.sourceId)).toEqual([STORED]);
    expect(payloads).toEqual([{}, { sourceId: STORED.sourceId }]);
  });
});
