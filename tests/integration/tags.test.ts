import { beforeEach, describe, expect, it } from 'vitest';
import {
  TAG_LIMIT,
  commandResultSchemas,
  resultSchemaFor,
  sourceTagsResultSchema,
  sourceTagsSchema,
  sourceTagsSetPayloadSchema,
} from '../../src/services/contracts';
import { readBrowserTags, resetBrowserTags, setSourceTags } from '../../src/services/tags';

const ROW = {
  sourceId: 'src-1',
  tags: ['ML', 'review'],
  updatedAt: '2026-11-21T10:00:00.000Z',
};

const manyTags = (count: number): string[] =>
  Array.from({ length: count }, (_value, index) => `tag-${index}`);

beforeEach(() => {
  resetBrowserTags();
});

describe('source_tags_set contract', () => {
  it('registers the command and its result schema', () => {
    expect(resultSchemaFor('source_tags_set')).toBeDefined();
    expect(commandResultSchemas).toHaveProperty('source_tags_set');
  });

  it('parses the payload, trimming the source id', () => {
    expect(
      sourceTagsSetPayloadSchema.parse({ sourceId: '  src-1  ', tags: [' one ', 'two'] }),
    ).toEqual({ sourceId: 'src-1', tags: [' one ', 'two'] });
  });

  it.each([
    ['a blank source id', { sourceId: '   ', tags: [] }],
    ['a missing source id', { tags: [] }],
    ['a non-array tag list', { sourceId: 'src-1', tags: 'ml' }],
    ['a numeric tag', { sourceId: 'src-1', tags: [1] }],
    ['one tag over the limit', { sourceId: 'src-1', tags: manyTags(TAG_LIMIT + 1) }],
  ])('rejects a payload with %s', (_label, payload) => {
    expect(sourceTagsSetPayloadSchema.safeParse(payload).success).toBe(false);
  });

  it('accepts exactly the limit', () => {
    expect(
      sourceTagsSetPayloadSchema.safeParse({ sourceId: 'src-1', tags: manyTags(TAG_LIMIT) })
        .success,
    ).toBe(true);
  });

  it('parses the returned row and rejects a stray over-limit row', () => {
    expect(sourceTagsSchema.parse(ROW)).toEqual(ROW);
    expect(sourceTagsResultSchema.parse({ source: ROW })).toEqual({ source: ROW });

    expect(sourceTagsSchema.safeParse({ ...ROW, tags: manyTags(TAG_LIMIT + 1) }).success).toBe(
      false,
    );
    expect(sourceTagsSchema.safeParse({ ...ROW, tags: [''] }).success).toBe(false);
    expect(sourceTagsSchema.safeParse({ ...ROW, updatedAt: '' }).success).toBe(false);
    expect(sourceTagsResultSchema.safeParse({ source: null }).success).toBe(false);
  });
});

describe('browser tag fallback', () => {
  it('round-trips a normalised list', async () => {
    const saved = await setSourceTags('src-1', [' ML ', 'ml', '', 'Deep Learning']);

    expect(saved.sourceId).toBe('src-1');
    expect(saved.tags).toEqual(['ML', 'Deep Learning']);
    expect(readBrowserTags('src-1')).toEqual(['ML', 'Deep Learning']);
    expect(Number.isNaN(Date.parse(saved.updatedAt))).toBe(false);
  });

  it('replaces rather than merges on a second write', async () => {
    await setSourceTags('src-1', ['one', 'two']);
    const replaced = await setSourceTags('src-1', ['three']);

    expect(replaced.tags).toEqual(['three']);
    expect(readBrowserTags('src-1')).toEqual(['three']);

    const cleared = await setSourceTags('src-1', []);
    expect(cleared.tags).toEqual([]);
    expect(readBrowserTags('src-1')).toEqual([]);
  });

  it('keeps tags per source', async () => {
    await setSourceTags('src-1', ['one']);
    await setSourceTags('src-2', ['two']);

    expect(readBrowserTags('src-1')).toEqual(['one']);
    expect(readBrowserTags('src-2')).toEqual(['two']);
    expect(readBrowserTags('src-3')).toBeUndefined();
  });

  it('accepts exactly the limit and refuses one more with details.max', async () => {
    const atLimit = await setSourceTags('src-limit', manyTags(TAG_LIMIT));
    expect(atLimit.tags).toHaveLength(TAG_LIMIT);

    await expect(setSourceTags('src-over', manyTags(TAG_LIMIT + 1))).rejects.toMatchObject({
      code: 'E_VALIDATION',
      details: { field: 'tags', max: TAG_LIMIT },
    });
    expect(readBrowserTags('src-over')).toBeUndefined();

    // The rejected list left the stored one untouched.
    await expect(setSourceTags('src-limit', manyTags(TAG_LIMIT + 1))).rejects.toMatchObject({
      code: 'E_VALIDATION',
    });
    expect(readBrowserTags('src-limit')).toHaveLength(TAG_LIMIT);
  });

  it('counts duplicates before applying the limit', async () => {
    const repeated = Array.from({ length: TAG_LIMIT * 2 }, () => 'repeated');

    const saved = await setSourceTags('src-dupe', repeated);

    expect(saved.tags).toEqual(['repeated']);
  });

  it('rejects a blank source id before storing anything', async () => {
    await expect(setSourceTags('   ', ['one'])).rejects.toMatchObject({
      code: 'E_VALIDATION',
    });
    expect(readBrowserTags('   ')).toBeUndefined();
  });
});
