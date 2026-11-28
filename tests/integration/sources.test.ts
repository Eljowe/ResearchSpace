import { describe, expect, it } from 'vitest';
import {
  deriveColumns,
  formatAuthorText,
  formatCslName,
  metadataComplete,
  parseAuthorText,
} from '../../src/lib/csl/derive';
import { cslItemSchema } from '../../src/lib/csl/schema';
import type { CslItem } from '../../src/lib/csl/types';
import {
  commandResultSchemas,
  sourceDeletePayloadSchema,
  sourceDeleteResultSchema,
  sourceLastReadSetPayloadSchema,
  sourceLastReadSetResultSchema,
  sourceReadingStatusSetPayloadSchema,
  updateSourceMetadataPayloadSchema,
  updateSourceMetadataResultSchema,
  type UpdateSourceMetadataResult,
} from '../../src/services/contracts';
import {
  deleteSource,
  getSourceOverview,
  listSources,
  resetBrowserLastReadAt,
  resetBrowserReadingStatus,
  setReadingStatus,
  setSourceLastRead,
  updateSourceMetadata,
} from '../../src/services/sources';

const validCsl: CslItem = {
  id: 'src-1',
  type: 'article-journal',
  title: 'Attention Is All You Need',
  author: [
    { family: 'Vaswani', given: 'Ashish' },
    { family: 'Shazeer', given: 'Noam' },
  ],
  issued: { 'date-parts': [[2017]] },
  'container-title': 'NeurIPS',
  DOI: '10.1000/example',
};

function withCsl<T extends object>(value: T): CslItem {
  return { ...validCsl, ...value };
}

describe('cslItemSchema', () => {
  it('accepts the CSL subset and keeps extra fields', () => {
    const parsed = cslItemSchema.parse({
      ...validCsl,
      publisher: 'Curran Associates',
    });

    expect(parsed.title).toBe('Attention Is All You Need');
    expect(parsed.author?.[0]).toEqual({ family: 'Vaswani', given: 'Ashish' });
    expect(parsed.publisher).toBe('Curran Associates');
  });

  it.each([
    ['an unknown item type', { type: 'hologram' }],
    ['an empty title', { title: '   ' }],
    ['a missing title', { title: undefined }],
    ['a month above 12', { issued: { 'date-parts': [[2020, 13]] } }],
    ['a month below 1', { issued: { 'date-parts': [[2020, 0]] } }],
    ['a day above 31', { issued: { 'date-parts': [[2020, 1, 32]] } }],
    ['an empty date', { issued: { 'date-parts': [] } }],
    ['a five-part date', { issued: { 'date-parts': [[2020, 1, 1, 1, 1]] } }],
    ['a date part that is not an array', { issued: { 'date-parts': [2020] } }],
    ['a non-numeric author family', { author: [{ family: 42 }] }],
  ])('rejects %s', (_label, patch) => {
    expect(cslItemSchema.safeParse(withCsl(patch)).success).toBe(false);
  });
});

describe('deriveColumns', () => {
  it.each([
    {
      label: 'a complete record',
      csl: validCsl,
      expected: {
        title: 'Attention Is All You Need',
        authors: 'Vaswani, Ashish; Shazeer, Noam',
        year: 2017,
        container: 'NeurIPS',
      },
      complete: true,
    },
    {
      label: 'a title only',
      csl: { type: 'document', title: 'Untitled import' },
      expected: { title: 'Untitled import', authors: '', year: null, container: null },
      complete: false,
    },
    {
      label: 'a literal author with a year and URL',
      csl: {
        type: 'report',
        title: 'World report',
        author: [{ literal: 'World Health Organization' }],
        issued: { year: 2020 },
        URL: 'https://example.org/report',
      },
      expected: {
        title: 'World report',
        authors: 'World Health Organization',
        year: 2020,
        container: null,
      },
      complete: false,
    },
    {
      label: 'a DOI instead of a container',
      csl: {
        type: 'article-journal',
        title: 'A study',
        author: [{ family: 'Doe', given: 'Jane' }],
        issued: { 'date-parts': [[2021, 6]] },
        DOI: '10.1000/study',
      },
      expected: { title: 'A study', authors: 'Doe, Jane', year: 2021, container: null },
      complete: true,
    },
  ])('derives $label', ({ csl, expected, complete }) => {
    const item = csl as CslItem;
    expect(deriveColumns(item)).toEqual(expected);
    expect(metadataComplete(item)).toBe(complete);
  });
});

describe('author text round trip', () => {
  it('parses semicolon-separated names and formats them back', () => {
    const text = 'Vaswani, Ashish; Shazeer, Noam Michael';
    expect(parseAuthorText(text)).toEqual([
      { family: 'Vaswani', given: 'Ashish' },
      { family: 'Shazeer', given: 'Noam Michael' },
    ]);
    expect(formatAuthorText({ type: 'other', title: 'x', author: parseAuthorText(text) })).toBe(
      text,
    );
  });

  it('splits on the last comma so suffixes stay in the family part', () => {
    expect(parseAuthorText('Smith, Jr., John')).toEqual([{ family: 'Smith, Jr.', given: 'John' }]);
    expect(formatCslName({ family: 'Smith, Jr.', given: 'John' })).toBe('Smith, Jr., John');
  });

  it('treats a name with no comma as family-only and skips empty segments', () => {
    expect(parseAuthorText(' Plato ; ; ')).toEqual([{ family: 'Plato' }]);
    expect(formatAuthorText({ type: 'other', title: 'x', author: [{ family: 'Plato' }] })).toBe(
      'Plato',
    );
  });
});

describe('update_source_metadata contracts', () => {
  it('parses the payload and rejects a blank title', () => {
    expect(updateSourceMetadataPayloadSchema.parse({ sourceId: 'src-1', csl: validCsl })).toEqual({
      sourceId: 'src-1',
      csl: validCsl,
    });

    expect(
      updateSourceMetadataPayloadSchema.safeParse({
        sourceId: 'src-1',
        csl: withCsl({ title: '' }),
      }).success,
    ).toBe(false);
  });

  it('parses the returned source row', () => {
    const result: UpdateSourceMetadataResult = {
      source: {
        id: 'src-1',
        csl: cslItemSchema.parse(validCsl),
        citeKey: 'vaswani2017attention',
        title: 'Attention Is All You Need',
        authors: 'Vaswani, Ashish; Shazeer, Noam',
        year: 2017,
        container: 'NeurIPS',
        doi: '10.1000/example',
        url: null,
        metadataIncomplete: false,
        updatedAt: '2026-11-21T10:00:00.000Z',
      },
    };

    expect(updateSourceMetadataResultSchema.parse(result)).toEqual(result);
  });

  it('rejects a row with the wrong flag type or an unknown CSL type', () => {
    const base = {
      id: 'src-1',
      csl: validCsl,
      citeKey: 'vaswani2017attention',
      title: 'Attention Is All You Need',
      authors: 'Vaswani, Ashish',
      year: 2017,
      container: null,
      doi: null,
      url: null,
      metadataIncomplete: false,
      updatedAt: '2026-11-21T10:00:00.000Z',
    };

    expect(
      updateSourceMetadataResultSchema.safeParse({
        source: { ...base, metadataIncomplete: 0 },
      }).success,
    ).toBe(false);
    expect(
      updateSourceMetadataResultSchema.safeParse({
        source: { ...base, csl: { ...validCsl, type: 'hologram' } },
      }).success,
    ).toBe(false);
  });
});

describe('browser metadata fallback', () => {
  it('derives the same columns and a cite key without IPC', async () => {
    const result = await updateSourceMetadata({ sourceId: 'src-1', csl: validCsl });

    expect(result.title).toBe('Attention Is All You Need');
    expect(result.authors).toBe('Vaswani, Ashish; Shazeer, Noam');
    expect(result.year).toBe(2017);
    expect(result.container).toBe('NeurIPS');
    expect(result.doi).toBe('10.1000/example');
    expect(result.url).toBeNull();
    expect(result.citeKey).toBe('vaswani2017attention');
    expect(result.metadataIncomplete).toBe(false);
    expect(Number.isNaN(Date.parse(result.updatedAt))).toBe(false);
  });

  it('rejects invalid CSL before sending it anywhere', async () => {
    const promise = updateSourceMetadata({
      sourceId: 'src-1',
      csl: withCsl({ issued: { 'date-parts': [[2020, 13]] } }),
    });

    await expect(promise).rejects.toMatchObject({ code: 'E_VALIDATION' });
  });
});

describe('sources_list rows', () => {
  it('carries a seeded paper’s stored abstract and url and nulls a row without them', async () => {
    const rows = await listSources();

    const detailed = rows.find((row) => row.id === 'src-001');
    expect(detailed).toBeDefined();
    expect(detailed?.abstract).toBe(
      'Sparse routing reaches dense-model quality with far fewer floating point operations per token, and a small load-balancing loss keeps expert utilisation stable.',
    );
    expect(detailed?.url).toBe('https://example.org/tmlr/sparse-routing');

    const plain = rows.find((row) => row.id === 'src-004');
    expect(plain).toBeDefined();
    expect(plain?.abstract).toBeNull();
    expect(plain?.url).toBeNull();
  });
});

describe('getSourceOverview', () => {
  it('carries the stored abstract the brief prompt and its content hash need', async () => {
    const detailed = await getSourceOverview('src-001');
    expect(detailed?.abstract).toBe(
      'Sparse routing reaches dense-model quality with far fewer floating point operations per token, and a small load-balancing loss keeps expert utilisation stable.',
    );

    // Same normalisation generation applies: no abstract and a blank one both
    // hash as null, so the reader can pass this value straight to the hash.
    const plain = await getSourceOverview('src-004');
    expect(plain?.abstract).toBeNull();
  });

  it('carries the stored reading status and never lets an auto write downgrade it', async () => {
    resetBrowserReadingStatus();

    expect((await getSourceOverview('src-001'))?.readingStatus).toBe('read');

    // An automatic write may not lower `read`, so the overview still says read.
    await setReadingStatus('src-001', 'unread');
    expect((await getSourceOverview('src-001'))?.readingStatus).toBe('read');

    // The user's explicit change is the one write that may lower it.
    await setReadingStatus('src-001', 'unread', { manual: true });
    expect((await getSourceOverview('src-001'))?.readingStatus).toBe('unread');

    resetBrowserReadingStatus();
  });
});

describe('source_delete contracts', () => {
  it('registers the command result and parses the payload and result', () => {
    expect(commandResultSchemas).toHaveProperty('source_delete');
    expect(sourceDeletePayloadSchema.parse({ sourceId: '  src-001  ' })).toEqual({
      sourceId: 'src-001',
    });
    expect(sourceDeleteResultSchema.parse({ sourceId: 'src-001' })).toEqual({
      sourceId: 'src-001',
    });
  });

  it.each([
    ['an empty id', { sourceId: '   ' }],
    ['a missing id', {}],
    ['a non-string id', { sourceId: 42 }],
  ])('rejects %s', (_label, payload) => {
    expect(sourceDeletePayloadSchema.safeParse(payload).success).toBe(false);
  });
});

describe('source reading status payload', () => {
  it('keeps manual optional and accepts both booleans', () => {
    expect(
      sourceReadingStatusSetPayloadSchema.parse({ sourceId: 'src-001', status: 'read' }),
    ).toEqual({ sourceId: 'src-001', status: 'read' });
    expect(
      sourceReadingStatusSetPayloadSchema.parse({
        sourceId: 'src-001',
        status: 'unread',
        manual: true,
      }),
    ).toEqual({ sourceId: 'src-001', status: 'unread', manual: true });
    expect(
      sourceReadingStatusSetPayloadSchema.safeParse({
        sourceId: 'src-001',
        status: 'unread',
        manual: 'yes',
      }).success,
    ).toBe(false);
  });

  it('writes a manual downgrade and keeps the automatic rule monotonic', async () => {
    resetBrowserReadingStatus();
    // The seed row starts read, so unread is a real downgrade.
    expect((await setReadingStatus('src-001', 'unread')).readingStatus).toBe('read');
    expect((await setReadingStatus('src-001', 'unread', { manual: true })).readingStatus).toBe(
      'unread',
    );
    expect((await setReadingStatus('src-001', 'skimming')).readingStatus).toBe('skimming');

    resetBrowserReadingStatus();
  });

  it('rejects an unknown source in browser mode', async () => {
    await expect(setReadingStatus('missing', 'read')).rejects.toMatchObject({
      code: 'E_NOT_FOUND',
    });
  });
});

describe('source_last_read_set contracts', () => {
  it('registers the command result and trims the payload id', () => {
    expect(commandResultSchemas).toHaveProperty('source_last_read_set');
    expect(sourceLastReadSetPayloadSchema.parse({ id: '  src-001  ' })).toEqual({ id: 'src-001' });

    const result = { id: 'src-001', lastReadAt: '2026-11-21T10:00:00.000Z' };
    expect(sourceLastReadSetResultSchema.parse(result)).toEqual(result);
  });

  it.each([
    ['a blank id', { id: '   ' }],
    ['a missing id', {}],
    ['a non-string id', { id: 42 }],
  ])('rejects %s', (_label, payload) => {
    expect(sourceLastReadSetPayloadSchema.safeParse(payload).success).toBe(false);
  });
});

describe('setSourceLastRead browser fallback', () => {
  it('stamps a listed row with the write time and rejects an unknown id', async () => {
    resetBrowserLastReadAt();

    const before = (await listSources()).find((row) => row.id === 'src-001');
    expect(before?.lastReadAt).toBeNull();

    const written = await setSourceLastRead('src-001');
    expect(Number.isNaN(Date.parse(written.lastReadAt))).toBe(false);

    const after = (await listSources()).find((row) => row.id === 'src-001');
    expect(after?.lastReadAt).toBe(written.lastReadAt);

    await expect(setSourceLastRead('missing')).rejects.toMatchObject({ code: 'E_NOT_FOUND' });

    resetBrowserLastReadAt();
  });
});

describe('deleteSource browser fallback', () => {
  it('refuses with a typed validation error instead of pretending', async () => {
    await expect(deleteSource('src-001')).rejects.toMatchObject({
      code: 'E_VALIDATION',
      message: expect.stringContaining('desktop app'),
    });
  });

  it('rejects a blank id before any boundary', async () => {
    await expect(deleteSource('   ')).rejects.toMatchObject({ code: 'E_VALIDATION' });
  });
});
