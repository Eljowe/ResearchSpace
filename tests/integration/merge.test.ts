import { beforeEach, describe, expect, it } from 'vitest';
import { createMemoryRepository } from '../../src/db/memory';
import type { Annotation, BoardNode, Source } from '../../src/lib/db/types';
import {
  commandResultSchemas,
  duplicateStatusPayloadSchema,
  duplicateStatusSchema,
  linkSourceFilePayloadSchema,
  linkSourceFileResultSchema,
  mergeDuplicatePayloadSchema,
  mergeDuplicateResultSchema,
  resultSchemaFor,
  sourceMetadataSchema,
} from '../../src/services/contracts';
import {
  checkDuplicate,
  hiddenBrowserSourceIds,
  linkSourceFile,
  mergeDuplicate,
  mergeDuplicateInBrowser,
  resetBrowserMerges,
  type BrowserMergeDeps,
} from '../../src/services/merge';

const METADATA = {
  id: 'src-1',
  csl: {
    id: 'src-1',
    type: 'article-journal',
    title: 'Attention Is All You Need',
  },
  citeKey: 'vaswani2017attention',
  title: 'Attention Is All You Need',
  authors: 'Vaswani, Ashish',
  year: 2017,
  container: 'NeurIPS',
  doi: '10.5555/3295222',
  url: null,
  metadataIncomplete: false,
  updatedAt: '2026-11-21T10:00:00.000Z',
};

function source(id: string, title: string, doi: string | null, tags: string[]): Source {
  return {
    id,
    title,
    authors: ['Author, Test'],
    year: 2024,
    venue: 'Journal',
    status: 'read',
    tags,
    kind: 'pdf',
    addedAt: '2026-11-01T10:00:00.000Z',
    doi,
  };
}

function annotation(id: string, sourceId: string): Annotation {
  return {
    id,
    sourceId,
    anchor: {
      sourceId,
      page: 1,
      rects: [],
      quote: 'A quoted sentence.',
      prefix: '',
      suffix: '',
      charStart: 0,
      charEnd: 10,
      method: 'exact',
      confidence: 1,
    },
    comment: '',
    color: 'accent',
    createdAt: '2026-11-02T10:00:00.000Z',
  };
}

function paperNode(id: string, refId: string): BoardNode {
  return {
    id,
    kind: 'paper',
    refId,
    x: 0,
    y: 0,
    z: 1,
    collapsed: false,
  };
}

function setup(): {
  repository: ReturnType<typeof createMemoryRepository>;
  tags: Map<string, string[]>;
  writes: Array<[string, string[]]>;
  deps: BrowserMergeDeps;
} {
  const repository = createMemoryRepository({
    sources: [
      source('src-keep', 'Keep me', '10.5555/ABC', ['keep']),
      source('src-absorb', 'Absorb me', '10.5555/abc', ['absorb']),
    ],
    notes: [],
    annotations: [annotation('ann-absorb', 'src-absorb'), annotation('ann-keep', 'src-keep')],
    boardNodes: [
      paperNode('node-absorb', 'src-absorb'),
      {
        id: 'node-note',
        kind: 'note',
        refId: 'note-1',
        x: 0,
        y: 0,
        z: 2,
        collapsed: false,
      },
    ],
    boardEdges: [],
  });

  const tags = new Map<string, string[]>([
    ['src-keep', ['keep']],
    ['src-absorb', ['absorb', 'KEEP']],
  ]);
  const writes: Array<[string, string[]]> = [];

  const deps: BrowserMergeDeps = {
    repository,
    readTags: (id) => tags.get(id),
    writeTags: (id, next) => {
      const copy = [...next];
      tags.set(id, copy);
      writes.push([id, copy]);
      return Promise.resolve();
    },
  };

  return { repository, tags, writes, deps };
}

beforeEach(() => {
  resetBrowserMerges();
});

describe('duplicate_status contract', () => {
  it('accepts a hash, a DOI, or both, and trims them', () => {
    expect(duplicateStatusPayloadSchema.parse({ contentHash: '  abc123 ' })).toEqual({
      contentHash: 'abc123',
    });
    expect(duplicateStatusPayloadSchema.parse({ doi: ' 10.5555/X ' })).toEqual({
      doi: '10.5555/X',
    });
    expect(
      duplicateStatusPayloadSchema.safeParse({ contentHash: 'abc', doi: '10.1/x' }).success,
    ).toBe(true);
  });

  it.each([
    ['neither identifier', {}],
    ['a blank hash', { contentHash: '   ' }],
    ['a blank DOI', { doi: '   ' }],
    ['a numeric DOI', { doi: 10 }],
  ])('rejects %s', (_label, payload) => {
    expect(duplicateStatusPayloadSchema.safeParse(payload).success).toBe(false);
  });

  it('parses every kind and rejects an inconsistent existingSourceId', () => {
    expect(duplicateStatusSchema.parse({ kind: 'none', existingSourceId: null })).toEqual({
      kind: 'none',
      existingSourceId: null,
    });
    expect(duplicateStatusSchema.parse({ kind: 'same-hash', existingSourceId: 'src-1' })).toEqual({
      kind: 'same-hash',
      existingSourceId: 'src-1',
    });
    expect(duplicateStatusSchema.parse({ kind: 'same-doi', existingSourceId: 'src-1' })).toEqual({
      kind: 'same-doi',
      existingSourceId: 'src-1',
    });

    expect(
      duplicateStatusSchema.safeParse({ kind: 'none', existingSourceId: 'src-1' }).success,
    ).toBe(false);
    expect(
      duplicateStatusSchema.safeParse({ kind: 'same-doi', existingSourceId: null }).success,
    ).toBe(false);
    expect(duplicateStatusSchema.safeParse({ kind: 'maybe', existingSourceId: null }).success).toBe(
      false,
    );
  });
});

describe('merge_duplicate contract', () => {
  it('trims the ids and accepts an equal pair', () => {
    expect(mergeDuplicatePayloadSchema.parse({ keepId: ' src-1 ', absorbId: 'src-2' })).toEqual({
      keepId: 'src-1',
      absorbId: 'src-2',
    });
    expect(
      mergeDuplicatePayloadSchema.safeParse({ keepId: 'src-1', absorbId: 'src-1' }).success,
    ).toBe(true);
  });

  it('rejects blank or missing ids', () => {
    for (const payload of [
      {},
      { keepId: 'src-1' },
      { keepId: '   ', absorbId: 'src-2' },
      { keepId: 'src-1', absorbId: '' },
    ]) {
      expect(mergeDuplicatePayloadSchema.safeParse(payload).success, JSON.stringify(payload)).toBe(
        false,
      );
    }
  });

  it('parses the kept source row and rejects a malformed one', () => {
    expect(mergeDuplicateResultSchema.parse({ source: METADATA })).toEqual({ source: METADATA });
    expect(sourceMetadataSchema.parse(METADATA)).toEqual(METADATA);

    expect(mergeDuplicateResultSchema.safeParse({}).success).toBe(false);
    expect(
      mergeDuplicateResultSchema.safeParse({
        source: { ...METADATA, csl: { type: 'article-journal', title: '' } },
      }).success,
    ).toBe(false);
    expect(
      mergeDuplicateResultSchema.safeParse({
        source: { ...METADATA, updatedAt: '' },
      }).success,
    ).toBe(false);
  });
});

describe('link_source_file contract', () => {
  it('accepts absolute Windows and POSIX paths', () => {
    expect(
      linkSourceFilePayloadSchema.parse({ sourceId: 'src-1', path: 'C:\\Papers\\second.pdf' }),
    ).toEqual({ sourceId: 'src-1', path: 'C:\\Papers\\second.pdf' });
    expect(
      linkSourceFilePayloadSchema.safeParse({ sourceId: 'src-1', path: '/home/me/second.pdf' })
        .success,
    ).toBe(true);
  });

  it('rejects a relative path or a blank source id', () => {
    expect(
      linkSourceFilePayloadSchema.safeParse({ sourceId: 'src-1', path: 'papers/second.pdf' })
        .success,
    ).toBe(false);
    expect(
      linkSourceFilePayloadSchema.safeParse({ sourceId: '   ', path: 'C:\\Papers\\second.pdf' })
        .success,
    ).toBe(false);
  });

  it('parses both linked outcomes', () => {
    expect(linkSourceFileResultSchema.parse({ sourceId: 'src-1', linked: true })).toEqual({
      sourceId: 'src-1',
      linked: true,
    });
    expect(linkSourceFileResultSchema.parse({ sourceId: 'src-1', linked: false })).toEqual({
      sourceId: 'src-1',
      linked: false,
    });
    expect(linkSourceFileResultSchema.safeParse({ sourceId: 'src-1', linked: 'yes' }).success).toBe(
      false,
    );
  });
});

describe('merge command registration', () => {
  it('registers every merge response schema', () => {
    for (const command of ['merge_duplicate', 'link_source_file', 'duplicate_status']) {
      expect(resultSchemaFor(command)).toBeDefined();
      expect(commandResultSchemas).toHaveProperty(command);
    }
  });
});

describe('browser merge fallback', () => {
  it('remaps annotations, their anchors, and board paper nodes', async () => {
    const { repository, deps } = setup();

    const metadata = await mergeDuplicateInBrowser('src-keep', 'src-absorb', deps);

    expect(metadata.id).toBe('src-keep');
    expect(metadata.title).toBe('Keep me');

    expect(repository.listAnnotations('src-absorb')).toEqual([]);
    const kept = repository.listAnnotations('src-keep');
    expect(kept.map((row) => row.id).sort()).toEqual(['ann-absorb', 'ann-keep']);
    expect(kept.every((row) => row.sourceId === 'src-keep')).toBe(true);
    expect(kept.every((row) => row.anchor.sourceId === 'src-keep')).toBe(true);

    const nodes = repository.listBoardNodes();
    const paper = nodes.filter((node) => node.kind === 'paper');
    expect(paper).toHaveLength(1);
    expect(paper[0]?.id).toBe('node-absorb');
    expect(paper[0]?.refId).toBe('src-keep');
    expect(nodes.find((node) => node.id === 'node-note')?.refId).toBe('note-1');
  });

  it('unions the tag lists case-insensitively and clears the absorbed store', async () => {
    const { tags, writes, deps } = setup();

    await mergeDuplicateInBrowser('src-keep', 'src-absorb', deps);

    expect(tags.get('src-keep')).toEqual(['keep', 'absorb']);
    expect(tags.get('src-absorb')).toEqual([]);
    expect(writes).toEqual([
      ['src-keep', ['keep', 'absorb']],
      ['src-absorb', []],
    ]);
  });

  it('hides the absorbed row while the keeper stays intact', async () => {
    const { repository, deps } = setup();

    await mergeDuplicateInBrowser('src-keep', 'src-absorb', deps);

    expect(hiddenBrowserSourceIds().has('src-absorb')).toBe(true);
    const visible = repository.listSources().filter((row) => !hiddenBrowserSourceIds().has(row.id));
    expect(visible.map((row) => row.id)).toEqual(['src-keep']);
    expect(visible[0]?.title).toBe('Keep me');
    expect(visible[0]?.tags).toEqual(['keep']);
    expect(repository.getSource('src-keep')?.doi).toBe('10.5555/ABC');
  });

  it('is a no-op when a row is merged into itself', async () => {
    const { repository, writes, deps } = setup();

    const metadata = await mergeDuplicateInBrowser('src-keep', 'src-keep', deps);

    expect(metadata.id).toBe('src-keep');
    expect(repository.listAnnotations('src-keep')).toHaveLength(1);
    expect(repository.listAnnotations('src-absorb')).toHaveLength(1);
    expect(writes).toEqual([]);
    expect(hiddenBrowserSourceIds().has('src-keep')).toBe(false);
  });

  it('rejects a missing keeper without touching the absorbed rows', async () => {
    const { repository, deps } = setup();

    await expect(mergeDuplicateInBrowser('missing', 'src-absorb', deps)).rejects.toMatchObject({
      code: 'E_NOT_FOUND',
    });
    expect(repository.listAnnotations('src-absorb')).toHaveLength(1);
  });

  it('routes the public merge call through the browser fallback in Node', async () => {
    const { repository, deps } = setup();

    await mergeDuplicate('src-keep', 'src-absorb', deps);

    expect(repository.listAnnotations('src-absorb')).toEqual([]);
    expect(repository.listAnnotations('src-keep')).toHaveLength(2);
  });

  it('checks a DOI case-insensitively and reports none for an unknown one', async () => {
    const { deps } = setup();

    expect(await checkDuplicate({ doi: '  10.5555/ABC ' }, deps)).toEqual({
      kind: 'same-doi',
      existingSourceId: 'src-keep',
    });
    expect(await checkDuplicate({ doi: '10.9999/missing' }, deps)).toEqual({
      kind: 'none',
      existingSourceId: null,
    });
    expect(await checkDuplicate({ contentHash: 'abc' }, deps)).toEqual({
      kind: 'none',
      existingSourceId: null,
    });
  });

  it('validates before dispatching and refuses linking without the desktop shell', async () => {
    await expect(checkDuplicate({}, {})).rejects.toBeInstanceOf(Error);
    await expect(linkSourceFile('src-1', 'relative.pdf')).rejects.toMatchObject({
      code: 'E_VALIDATION',
    });
    await expect(linkSourceFile('src-1', 'C:\\Papers\\second.pdf')).rejects.toMatchObject({
      code: 'E_VALIDATION',
      message: 'Linking a second PDF needs the desktop app.',
    });
  });
});
