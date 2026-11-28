/**
 * The extraction cache (TASKS M8-02).
 *
 * Everything here runs against an injected IPC seam, the in-memory browser
 * registry, and a fake extractor: the shape of the two payloads, the hit/miss
 * union, and the rule that a cache problem never fails a load.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import type { ExtractionResult } from '../../../../src/services/pdf/schema';
import { extractionResultSchema } from '../../../../src/services/pdf/schema';
import type { PdfExtractor } from '../../../../src/services/pdf/extractor';
import {
  CACHE_READ_WARNING,
  CACHE_WRITE_WARNING,
  cachePayloadOf,
  defaultExtractionCacheIpc,
  extractionCacheReadSchema,
  loadExtraction,
  readExtractionCache,
  writeExtractionCache,
  type CachedExtractionPayload,
  type ExtractionCacheIpc,
} from '../../../../src/services/pdf/extractionCache';
import { resetCommandRegistry } from '../../../../src/services/ipcRegistry';
import { ocrExtractorVersion } from '../../../../src/lib/ocr/merge';

const HASH = 'a'.repeat(64);
const EXTRACTOR_VERSION = 'pdfjs-dist@6.v1';

const extraction: ExtractionResult = {
  extractorVersion: EXTRACTOR_VERSION,
  docText: 'hello',
  pages: [{ page: 1, charStart: 0, charEnd: 5 }],
  layout: {
    pageCount: 1,
    pages: [{ page: 1, width: 10, height: 10 }],
    items: [],
  },
  warnings: [],
};

function hitPayload(): Record<string, unknown> {
  const payload = cachePayloadOf(extraction);
  // Everything crosses the IPC boundary as JSON, so parse a JSON copy.
  return JSON.parse(
    JSON.stringify({
      state: 'hit',
      extractHash: HASH,
      text: payload.text,
      layout: payload.layout,
    }),
  ) as Record<string, unknown>;
}

function fakeExtractor(count: { calls: number }): PdfExtractor {
  return {
    id: 'fake',
    version: EXTRACTOR_VERSION,
    extract: () => {
      count.calls += 1;
      return Promise.resolve(extraction);
    },
  };
}

function missIpc(): ExtractionCacheIpc {
  return {
    read: () => Promise.resolve({ state: 'miss', reason: 'not-found' }),
    write: () => Promise.resolve({ extractHash: HASH }),
  };
}

describe('the read union', () => {
  it('accepts a hit carrying both payloads and a misses with every reason', () => {
    const read = extractionCacheReadSchema.parse(hitPayload());
    expect(read.state).toBe('hit');

    for (const reason of ['not-found', 'version', 'hash', 'malformed', 'too-large', 'no-hash']) {
      const miss = extractionCacheReadSchema.parse({ state: 'miss', reason });
      expect(miss.state).toBe('miss');
    }
  });

  it('rejects a malformed hit, an unknown miss reason, and an unknown state', () => {
    const malformed: unknown[] = [
      // A truncated hash and a payload that is not the text record.
      { ...hitPayload(), extractHash: 'abc' },
      { ...hitPayload(), text: { docText: 'hello' } },
      { ...hitPayload(), layout: [] },
      { state: 'miss', reason: 'gone' },
      { state: 'maybe' },
      null,
    ];

    for (const value of malformed) {
      expect(() => extractionCacheReadSchema.parse(value)).toThrow(z.ZodError);
    }
  });
});

describe('loadExtraction', () => {
  it('reuses a hit, never running the extractor, and never writing', async () => {
    const calls = { calls: 0 };
    const written: unknown[] = [];
    const ipc: ExtractionCacheIpc = {
      read: () => Promise.resolve(hitPayload()),
      write: (input) => {
        written.push(input);
        return Promise.resolve({ extractHash: HASH });
      },
    };

    const loaded = await loadExtraction({
      sourceId: 'src-1',
      bytes: Uint8Array.from([1, 2, 3]),
      extractor: fakeExtractor(calls),
      ipc,
    });

    expect(loaded.fromCache).toBe(true);
    expect(loaded.warning).toBeUndefined();
    expect(loaded.extraction).toEqual(extraction);
    expect(calls.calls).toBe(0);
    expect(written).toEqual([]);
  });

  it('extracts exactly once on a miss and writes the payloads it produced', async () => {
    const calls = { calls: 0 };
    const written: CachedExtractionPayload[] = [];
    const ipc: ExtractionCacheIpc = {
      read: missIpc().read,
      write: (input) => {
        written.push({ text: input.text, layout: input.layout });
        return Promise.resolve({ extractHash: HASH });
      },
    };

    const loaded = await loadExtraction({
      sourceId: 'src-1',
      bytes: Uint8Array.from([1, 2, 3]),
      extractor: fakeExtractor(calls),
      ipc,
    });

    expect(loaded.fromCache).toBe(false);
    expect(loaded.warning).toBeUndefined();
    expect(loaded.extraction).toEqual(extraction);
    expect(calls.calls).toBe(1);
    expect(written).toEqual([cachePayloadOf(extraction)]);
  });

  it('still returns the extraction when the write fails, with a warning', async () => {
    const calls = { calls: 0 };
    const ipc: ExtractionCacheIpc = {
      read: missIpc().read,
      write: () => Promise.reject(new Error('disk full')),
    };

    const loaded = await loadExtraction({
      sourceId: 'src-1',
      bytes: Uint8Array.from([1, 2, 3]),
      extractor: fakeExtractor(calls),
      ipc,
    });

    expect(loaded.extraction).toEqual(extraction);
    expect(loaded.fromCache).toBe(false);
    expect(loaded.warning).toBe(CACHE_WRITE_WARNING);
    expect(calls.calls).toBe(1);
  });

  it('treats a hit whose payloads no longer agree as a miss and recomputes', async () => {
    const calls = { calls: 0 };
    const writes: unknown[] = [];
    const payload = hitPayload();
    const ipc: ExtractionCacheIpc = {
      // Two page layouts for a one-page record: the union accepts each half,
      // the extraction invariants do not.
      read: () =>
        Promise.resolve({
          ...payload,
          layout: {
            pageCount: 2,
            pages: [
              { page: 1, width: 10, height: 10 },
              { page: 2, width: 10, height: 10 },
            ],
            items: [],
          },
        }),
      write: (input) => {
        writes.push(input);
        return Promise.resolve({ extractHash: HASH });
      },
    };

    const loaded = await loadExtraction({
      sourceId: 'src-1',
      bytes: Uint8Array.from([1, 2, 3]),
      extractor: fakeExtractor(calls),
      ipc,
    });

    expect(loaded.fromCache).toBe(false);
    expect(loaded.warning).toBe(CACHE_READ_WARNING);
    expect(loaded.extraction).toEqual(extraction);
    expect(calls.calls).toBe(1);
    expect(writes).toHaveLength(1);
  });

  it('extracts without touching any cache when the transport is null', async () => {
    const calls = { calls: 0 };

    const loaded = await loadExtraction({
      sourceId: 'src-1',
      bytes: Uint8Array.from([1, 2, 3]),
      extractor: fakeExtractor(calls),
      ipc: null,
    });

    expect(loaded.fromCache).toBe(false);
    expect(loaded.warning).toBeUndefined();
    expect(calls.calls).toBe(1);
  });
});

/** A hit payload for any extraction, not just the fixture one. */
function hitFor(extracted: ExtractionResult): Record<string, unknown> {
  const payload = cachePayloadOf(extracted);
  return JSON.parse(
    JSON.stringify({
      state: 'hit',
      extractHash: HASH,
      text: payload.text,
      layout: payload.layout,
    }),
  ) as Record<string, unknown>;
}

/** An IPC keyed by the exact version string, recording the versions asked for. */
function versionedIpc(hits: ReadonlyMap<string, unknown>): {
  ipc: ExtractionCacheIpc;
  reads: string[];
} {
  const reads: string[] = [];
  return {
    reads,
    ipc: {
      read: (_sourceId, extractorVersion) => {
        reads.push(extractorVersion);
        return Promise.resolve(hits.get(extractorVersion) ?? { state: 'miss', reason: 'version' });
      },
      write: () => Promise.resolve({ extractHash: HASH }),
    },
  };
}

describe('loadExtraction after OCR', () => {
  it('reopens the OCR-merged entry instead of the digital one', async () => {
    const calls = { calls: 0 };
    const merged: ExtractionResult = {
      ...extraction,
      extractorVersion: ocrExtractorVersion(EXTRACTOR_VERSION),
      warnings: ['ocr: 1 page recognised'],
    };
    const { ipc, reads } = versionedIpc(new Map([[merged.extractorVersion, hitFor(merged)]]));

    const loaded = await loadExtraction({
      sourceId: 'src-1',
      bytes: Uint8Array.from([1, 2, 3]),
      extractor: fakeExtractor(calls),
      ipc,
    });

    expect(loaded.fromCache).toBe(true);
    expect(loaded.extraction).toEqual(merged);
    expect(calls.calls).toBe(0);
    expect(reads).toEqual([ocrExtractorVersion(EXTRACTOR_VERSION)]);
  });

  it('ignores an OCR entry filed under a different base version', async () => {
    const calls = { calls: 0 };
    const stale: ExtractionResult = {
      ...extraction,
      extractorVersion: ocrExtractorVersion('pdfjs-dist@5.v1'),
    };
    const { ipc, reads } = versionedIpc(new Map([[stale.extractorVersion, hitFor(stale)]]));

    const loaded = await loadExtraction({
      sourceId: 'src-1',
      bytes: Uint8Array.from([1, 2, 3]),
      extractor: fakeExtractor(calls),
      ipc,
    });

    expect(loaded.fromCache).toBe(false);
    expect(calls.calls).toBe(1);
    // A base-version bump moves both candidate keys, so the old entry misses.
    expect(reads).toEqual([ocrExtractorVersion(EXTRACTOR_VERSION), EXTRACTOR_VERSION]);
  });
});

describe('writer and reader agree', () => {
  it('round-trips the writer payload through the real reader schemas', () => {
    const payload = cachePayloadOf(extraction);
    const wire = JSON.parse(
      JSON.stringify({
        state: 'hit',
        extractHash: HASH,
        text: payload.text,
        layout: payload.layout,
      }),
    ) as unknown;

    const read = extractionCacheReadSchema.parse(wire);
    if (read.state !== 'hit') throw new Error('expected a hit');

    const reassembled = extractionResultSchema.parse({
      ...read.text,
      layout: read.layout,
    });

    expect(reassembled).toEqual(extraction);
  });
});

describe('the default transport', () => {
  afterEach(() => {
    resetCommandRegistry();
  });

  it('goes through services/ipc, so browser mode misses then hits the registry fixture', async () => {
    const ipc = defaultExtractionCacheIpc();
    const payload = cachePayloadOf(extraction);

    const miss = await readExtractionCache('src-default', EXTRACTOR_VERSION, ipc);
    expect(miss).toEqual({ state: 'miss', reason: 'not-found' });

    const hash = await writeExtractionCache('src-default', EXTRACTOR_VERSION, payload, ipc);
    expect(hash).toMatch(/^[a-f0-9]{64}$/);

    const hit = await readExtractionCache('src-default', EXTRACTOR_VERSION, ipc);
    expect(hit).toEqual({
      state: 'hit',
      extractHash: hash,
      text: payload.text,
      layout: payload.layout,
    });
  });
});
