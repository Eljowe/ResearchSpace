import { beforeEach, describe, expect, it, vi } from 'vitest';
import { UNDO_WINDOW_MS, undoWindow } from '../../src/features/reader/annotationModel';
import {
  anchorRecordSchema,
  anchorSelectionSchema,
  annotationCreatePayloadSchema,
  annotationRecordSchema,
  annotationsListResultSchema,
  commandResultSchemas,
  resultSchemaFor,
} from '../../src/services/contracts';
import {
  createAnnotation,
  deleteAnnotation,
  listAnnotations,
  reanchorAnnotation,
  resetBrowserAnnotations,
  updateAnnotation,
} from '../../src/services/annotations';

const ANCHOR = {
  quote: 'Routing is stable.',
  prefix: 'we show that ',
  suffix: ' across seeds',
  page: 2,
  rects: [{ page: 2, x: 72, y: 100, w: 220, h: 12 }],
  method: 'exact' as const,
  confidence: 1,
  charStart: 10,
  charEnd: 28,
};

const STORED_ANCHOR = {
  id: 'anchor-1',
  sourceId: 'src-001',
  sectionId: null,
  ownerKind: 'annotation' as const,
  ownerId: 'ann-1',
  quoteIndex: 0,
  quote: ANCHOR.quote,
  page: 2,
  rects: ANCHOR.rects,
  prefix: ANCHOR.prefix,
  suffix: ANCHOR.suffix,
  charStart: ANCHOR.charStart,
  charEnd: ANCHOR.charEnd,
  method: 'exact' as const,
  confidence: 1,
  createdAt: '2026-11-21T10:00:00.000Z',
  updatedAt: '2026-11-21T10:00:00.000Z',
  orphanedAt: null,
};

const STORED_ANNOTATION = {
  id: 'ann-1',
  sourceId: 'src-001',
  anchorId: 'anchor-1',
  kind: 'highlight' as const,
  color: 'yellow' as const,
  page: 2,
  rects: ANCHOR.rects,
  bodyMd: null,
  createdAt: '2026-11-21T10:00:00.000Z',
  updatedAt: '2026-11-21T10:00:00.000Z',
  anchor: STORED_ANCHOR,
};

const COMMANDS = [
  'annotations_list',
  'annotation_create',
  'annotation_update',
  'annotation_reanchor',
  'annotation_delete',
] as const;

describe('annotation contracts', () => {
  it('registers a result schema for every annotation command', () => {
    for (const command of COMMANDS) {
      expect(resultSchemaFor(command), command).toBeDefined();
      expect(commandResultSchemas).toHaveProperty(command);
    }
  });

  it('parses a stored annotation with its joined anchor', () => {
    const parsed = annotationRecordSchema.parse(STORED_ANNOTATION);
    expect(parsed.anchor?.ownerKind).toBe('annotation');
    expect(parsed.anchor?.rects).toEqual(ANCHOR.rects);
    expect(parsed.page).toBe(2);
    expect(
      annotationsListResultSchema.parse({ annotations: [STORED_ANNOTATION] }).annotations,
    ).toHaveLength(1);
  });

  it.each([
    ['an unknown colour', { ...STORED_ANNOTATION, color: 'chartreuse' }],
    ['an unknown kind', { ...STORED_ANNOTATION, kind: 'scribble' }],
    ['a fractional page', { ...STORED_ANNOTATION, page: 1.5 }],
    ['a negative page', { ...STORED_ANNOTATION, page: 0 }],
    ['a non-null body of the wrong type', { ...STORED_ANNOTATION, bodyMd: 4 }],
    [
      'an anchor with a bad method',
      { ...STORED_ANNOTATION, anchor: { ...STORED_ANCHOR, method: 'manual' } },
    ],
    [
      'an anchor confidence outside 0..1',
      { ...STORED_ANNOTATION, anchor: { ...STORED_ANCHOR, confidence: 1.2 } },
    ],
  ])('rejects %s', (_label, value) => {
    expect(annotationRecordSchema.safeParse(value).success).toBe(false);
  });

  it('parses the selection anchor and rejects an orphan or an empty range', () => {
    expect(anchorSelectionSchema.parse(ANCHOR)).toMatchObject({ page: 2, method: 'exact' });

    expect(
      anchorSelectionSchema.safeParse({ ...ANCHOR, method: 'orphan' }).success,
      'an annotation cannot be created as an orphan',
    ).toBe(false);
    expect(anchorSelectionSchema.safeParse({ ...ANCHOR, charEnd: ANCHOR.charStart }).success).toBe(
      false,
    );
    expect(anchorSelectionSchema.safeParse({ ...ANCHOR, page: 0 }).success).toBe(false);
    expect(
      anchorSelectionSchema.safeParse({
        ...ANCHOR,
        rects: [{ page: 2, x: 72, y: 100, w: -1, h: 12 }],
      }).success,
    ).toBe(false);
    expect(anchorRecordSchema.safeParse({ ...STORED_ANCHOR, page: null }).success).toBe(true);
  });

  it('parses the create payload and rejects an unsupported style', () => {
    const payload = {
      sourceId: 'src-001',
      anchor: ANCHOR,
      kind: 'highlight',
      color: 'green',
      body: 'Check this.',
    };
    expect(annotationCreatePayloadSchema.parse(payload)).toMatchObject({ color: 'green' });
    expect(annotationCreatePayloadSchema.safeParse({ ...payload, color: 'orange' }).success).toBe(
      false,
    );
    expect(annotationCreatePayloadSchema.safeParse({ ...payload, kind: 'scribble' }).success).toBe(
      false,
    );
    expect(
      annotationCreatePayloadSchema.safeParse({ ...payload, body: 'b'.repeat(10_001) }).success,
    ).toBe(false);
  });
});

describe('browser annotation store', () => {
  beforeEach(() => {
    resetBrowserAnnotations();
  });

  function create(overrides: Partial<Parameters<typeof createAnnotation>[0]> = {}) {
    return createAnnotation({
      sourceId: 'src-001',
      anchor: ANCHOR,
      kind: 'highlight',
      color: 'yellow',
      ...overrides,
    });
  }

  it('creates a highlight with its anchor and lists it for the source', async () => {
    const created = await create();

    expect(created.anchor?.ownerKind).toBe('annotation');
    expect(created.anchor?.ownerId).toBe(created.id);
    expect(created.anchor?.quote).toBe(ANCHOR.quote);
    expect(created.anchor?.rects).toEqual(ANCHOR.rects);
    expect(created.rects).toEqual(ANCHOR.rects);

    const listed = await listAnnotations('src-001');
    expect(listed).toHaveLength(1);
    expect(listed[0]?.id).toBe(created.id);
    expect(await listAnnotations('src-999')).toEqual([]);
  });

  it('stores a note body and updates colour and body', async () => {
    const created = await create({ kind: 'note', color: 'blue', body: 'Why it matters.' });
    expect(created.kind).toBe('note');
    expect(created.bodyMd).toBe('Why it matters.');

    const updated = await updateAnnotation({
      id: created.id,
      color: 'pink',
      body: 'Reworded.',
    });
    expect(updated.color).toBe('pink');
    expect(updated.bodyMd).toBe('Reworded.');

    const listed = await listAnnotations('src-001');
    expect(listed[0]).toMatchObject({ color: 'pink', bodyMd: 'Reworded.' });
  });

  it('turns an empty body into null', async () => {
    const created = await create({ kind: 'note', body: 'Temporary.' });
    const cleared = await updateAnnotation({ id: created.id, body: '   ' });
    expect(cleared.bodyMd).toBeNull();
  });

  it('moves the annotation and its anchor to the geometry a re-extraction found', async () => {
    const created = await create();
    const createdAnchor = created.anchor;
    if (createdAnchor === null) throw new Error('test setup: the annotation has no anchor');

    const moved = [{ page: 4, x: 90, y: 210, w: 180, h: 12 }];
    const payload = {
      id: created.id,
      anchor: {
        page: 4,
        rects: moved,
        charStart: 640,
        charEnd: 658,
        prefix: 'a shifted ',
        suffix: ' in the new text',
        method: 'context' as const,
        confidence: 0.88,
      },
    };

    // Pin the clock so the refreshed `updatedAt` and the stable second call are
    // both checked without depending on millisecond timing.
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-12-01T09:00:00.000Z'));

      const reanchored = await reanchorAnnotation(payload);
      expect(reanchored.page).toBe(4);
      expect(reanchored.rects).toEqual(moved);

      const anchor = reanchored.anchor;
      if (anchor === null) throw new Error('the anchor should still be joined');
      expect(anchor.page).toBe(4);
      expect(anchor.rects).toEqual(moved);
      expect(anchor.charStart).toBe(640);
      expect(anchor.charEnd).toBe(658);
      expect(anchor.prefix).toBe('a shifted ');
      expect(anchor.suffix).toBe(' in the new text');
      expect(anchor.method).toBe('context');
      expect(anchor.confidence).toBe(0.88);
      expect(anchor.orphanedAt).toBeNull();
      expect(anchor.quote).toBe(ANCHOR.quote);
      expect(anchor.updatedAt).toBe('2026-12-01T09:00:00.000Z');
      expect(anchor.updatedAt).not.toBe(createdAnchor.updatedAt);
      expect(reanchored.updatedAt).toBe('2026-12-01T09:00:00.000Z');

      const again = await reanchorAnnotation(payload);
      expect(again).toEqual(reanchored);
    } finally {
      vi.useRealTimers();
    }

    const listed = await listAnnotations('src-001');
    expect(listed[0]).toMatchObject({ page: 4, rects: moved });
    expect(listed[0]?.anchor?.charStart).toBe(640);
  });

  it('orphans the anchor and keeps the annotation geometry for Locate manually', async () => {
    const created = await create();

    const orphaned = await reanchorAnnotation({ id: created.id, anchor: null });

    // The annotation keeps the last known spot the manual locate starts from.
    expect(orphaned.page).toBe(created.page);
    expect(orphaned.rects).toEqual(created.rects);

    const anchor = orphaned.anchor;
    if (anchor === null) throw new Error('the anchor should still be joined');
    expect(anchor.method).toBe('orphan');
    expect(anchor.page).toBeNull();
    expect(anchor.rects).toEqual([]);
    expect(anchor.charStart).toBeNull();
    expect(anchor.charEnd).toBeNull();
    expect(anchor.confidence).toBe(0);
    expect(anchor.orphanedAt).not.toBeNull();
    expect(anchor.quote).toBe(ANCHOR.quote);
  });

  it('reports a missing source and a missing annotation', async () => {
    await expect(
      createAnnotation({
        sourceId: 'src-missing',
        anchor: ANCHOR,
        kind: 'highlight',
        color: 'yellow',
      }),
    ).rejects.toMatchObject({ code: 'E_NOT_FOUND' });

    await expect(updateAnnotation({ id: 'missing', color: 'green' })).rejects.toMatchObject({
      code: 'E_NOT_FOUND',
    });
    await expect(deleteAnnotation('missing')).rejects.toMatchObject({ code: 'E_NOT_FOUND' });
  });

  it('delete removes the row and reset restores an empty store', async () => {
    const created = await create();
    expect(await listAnnotations('src-001')).toHaveLength(1);

    expect(await deleteAnnotation(created.id)).toEqual({ id: created.id });
    expect(await listAnnotations('src-001')).toEqual([]);

    await create();
    resetBrowserAnnotations();
    expect(await listAnnotations('src-001')).toEqual([]);
  });

  it('keeps a deferred delete until the delete call is made', async () => {
    const created = await create();
    const deletedAt = 1_000_000;

    // The UI hides the row and starts a five second window; the store still has
    // the row, so undo needs no database call.
    expect(undoWindow(deletedAt + 2_000, deletedAt).expired).toBe(false);
    expect(await listAnnotations('src-001')).toHaveLength(1);

    // Undo: nothing was deleted. Expiry: the deferred call removes the row.
    expect(await listAnnotations('src-001')).toHaveLength(1);
    await deleteAnnotation(created.id);
    expect(undoWindow(deletedAt + UNDO_WINDOW_MS, deletedAt).expired).toBe(true);
    expect(await listAnnotations('src-001')).toEqual([]);
  });
});
