/**
 * Annotations: highlight/note creation, listing, editing and hard delete
 * (TASKS M3-01, M3-02).
 *
 * Desktop: `annotation_create` stores the resolved anchor and the annotation
 * in one Rust transaction, `annotations_list` joins the anchor back for the
 * overlay and rail, `annotation_update` / `annotation_delete` edit and remove,
 * and `annotation_reanchor` moves the geometry after a re-extraction (TASKS
 * M8-05). Every response is parsed against `src/services/contracts.ts`.
 *
 * Browser: there is no SQLite, so a module-level store mirrors the same rows.
 * It starts from the seeded annotations of the demo paper so the stub reader
 * keeps showing them, then accepts new rows. The undo toast defers the delete
 * call; nothing here depends on the renderer.
 */

import { repository } from '../db/memory';
import type { Annotation as SeedAnnotation } from '../lib/db/types';
import {
  IpcError,
  annotationsListPayloadSchema,
  annotationCreatePayloadSchema,
  annotationDeletePayloadSchema,
  annotationReanchorPayloadSchema,
  annotationUpdatePayloadSchema,
  type AnnotationColor,
  type AnnotationCreatePayload,
  type AnnotationDeletePayload,
  type AnnotationDeleteResult,
  type AnnotationReanchorPayload,
  type AnnotationRecord,
  type AnnotationResult,
  type AnnotationsListPayload,
  type AnnotationsListResult,
  type AnnotationUpdatePayload,
} from './contracts';
import { invoke, isTauriRuntime } from './ipc';

const SEED_COLORS: Record<SeedAnnotation['color'], AnnotationColor> = {
  accent: 'blue',
  success: 'green',
  warning: 'yellow',
  danger: 'pink',
};

/** Browser rows; `null` means "not initialised yet" so the seed loads once. */
let browserStore: AnnotationRecord[] | null = null;

/** Restores the browser store; tests call this between cases. */
export function resetBrowserAnnotations(): void {
  browserStore = [];
}

function nowIso(): string {
  return new Date().toISOString();
}

function browserId(): string {
  const source = globalThis.crypto;
  if (source !== undefined && typeof source.randomUUID === 'function') {
    return source.randomUUID();
  }
  // UUIDv7 arrives with the Rust shell; the browser fallback needs uniqueness,
  // not time ordering.
  return `browser-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function cloneRecord(record: AnnotationRecord): AnnotationRecord {
  return {
    ...record,
    rects: record.rects.map((rect) => ({ ...rect })),
    anchor:
      record.anchor === null
        ? null
        : { ...record.anchor, rects: record.anchor.rects.map((rect) => ({ ...rect })) },
  };
}

function compareRecords(a: AnnotationRecord, b: AnnotationRecord): number {
  if (a.page !== b.page) return a.page - b.page;
  const ay = a.anchor?.rects[0]?.y ?? a.rects[0]?.y ?? Number.POSITIVE_INFINITY;
  const by = b.anchor?.rects[0]?.y ?? b.rects[0]?.y ?? Number.POSITIVE_INFINITY;
  if (ay !== by) return ay - by;
  return a.createdAt.localeCompare(b.createdAt);
}

/** Converting a seeded demo row into the persisted record shape. */
function recordFromSeed(annotation: SeedAnnotation): AnnotationRecord {
  const anchorId = `anchor-${annotation.id}`;
  const color = SEED_COLORS[annotation.color] ?? 'yellow';
  const rects = annotation.anchor.rects.map((rect) => ({
    page: annotation.anchor.page,
    x: rect.x,
    y: rect.y,
    w: rect.w,
    h: rect.h,
  }));
  const body = annotation.comment.trim().length === 0 ? null : annotation.comment;
  const createdAt = annotation.createdAt;

  return {
    id: annotation.id,
    sourceId: annotation.sourceId,
    anchorId,
    kind: 'highlight',
    color,
    page: annotation.anchor.page,
    rects,
    bodyMd: body,
    createdAt,
    updatedAt: createdAt,
    anchor: {
      id: anchorId,
      sourceId: annotation.sourceId,
      sectionId: null,
      ownerKind: 'annotation',
      ownerId: annotation.id,
      quoteIndex: 0,
      quote: annotation.anchor.quote,
      page: annotation.anchor.page,
      rects,
      prefix: annotation.anchor.prefix,
      suffix: annotation.anchor.suffix,
      charStart: annotation.anchor.charStart,
      charEnd: annotation.anchor.charEnd,
      method: annotation.anchor.method,
      confidence: annotation.anchor.confidence,
      createdAt,
      updatedAt: createdAt,
      orphanedAt: null,
    },
  };
}

function store(): AnnotationRecord[] {
  if (browserStore === null) {
    browserStore = repository.listAnnotations().map(recordFromSeed);
  }
  return browserStore;
}

function validationError(
  message: string,
  issues: readonly { path: PropertyKey[]; code: string }[],
): IpcError {
  return new IpcError({
    code: 'E_VALIDATION',
    message,
    details: {
      issues: issues.map((issue) => ({ path: issue.path.join('.'), code: issue.code })),
    },
  });
}

function parseListPayload(input: unknown): AnnotationsListPayload {
  const parsed = annotationsListPayloadSchema.safeParse(input);
  if (!parsed.success) {
    throw validationError('A source id is required.', parsed.error.issues);
  }
  return parsed.data;
}

function parseCreatePayload(input: unknown): AnnotationCreatePayload {
  const parsed = annotationCreatePayloadSchema.safeParse(input);
  if (!parsed.success) {
    throw validationError('The annotation could not be created.', parsed.error.issues);
  }
  return parsed.data;
}

function parseUpdatePayload(input: unknown): AnnotationUpdatePayload {
  const parsed = annotationUpdatePayloadSchema.safeParse(input);
  if (!parsed.success) {
    throw validationError('The annotation could not be updated.', parsed.error.issues);
  }
  return parsed.data;
}

function parseDeletePayload(input: unknown): AnnotationDeletePayload {
  const parsed = annotationDeletePayloadSchema.safeParse(input);
  if (!parsed.success) {
    throw validationError('An annotation id is required.', parsed.error.issues);
  }
  return parsed.data;
}

function parseReanchorPayload(input: unknown): AnnotationReanchorPayload {
  const parsed = annotationReanchorPayloadSchema.safeParse(input);
  if (!parsed.success) {
    throw validationError('The annotation could not be re-anchored.', parsed.error.issues);
  }
  return parsed.data;
}

function browserSourceExists(sourceId: string): boolean {
  return repository.listSources().some((source) => source.id === sourceId);
}

/** Every live annotation of one paper, ordered by page then position. */
export async function listAnnotations(sourceId: string): Promise<AnnotationRecord[]> {
  const payload = parseListPayload({ sourceId });

  if (!isTauriRuntime()) {
    return store()
      .filter((annotation) => annotation.sourceId === payload.sourceId)
      .sort(compareRecords)
      .map(cloneRecord);
  }

  const result = await invoke<AnnotationsListResult>('annotations_list', payload);
  return result.annotations;
}

/**
 * Stores one resolved selection as an anchor plus an annotation.
 *
 * The caller must have resolved the selection with
 * `anchorFromSelection`; the payload's rects are the renderer's truth, while the
 * anchor keeps the quote and offsets for re-anchoring.
 */
export async function createAnnotation(input: AnnotationCreatePayload): Promise<AnnotationRecord> {
  const payload = parseCreatePayload(input);

  if (!isTauriRuntime()) {
    if (!browserSourceExists(payload.sourceId)) {
      throw new IpcError({
        code: 'E_NOT_FOUND',
        message: `No source with id ${payload.sourceId}.`,
      });
    }

    const id = browserId();
    const anchorId = `anchor-${id}`;
    const createdAt = nowIso();
    const rects = payload.anchor.rects.map((rect) => ({ ...rect }));
    const rawBody = payload.body;
    const body = rawBody === undefined || rawBody.trim().length === 0 ? null : rawBody;

    const record: AnnotationRecord = {
      id,
      sourceId: payload.sourceId,
      anchorId,
      kind: payload.kind,
      color: payload.color,
      page: payload.anchor.page,
      rects,
      bodyMd: body,
      createdAt,
      updatedAt: createdAt,
      anchor: {
        id: anchorId,
        sourceId: payload.sourceId,
        sectionId: null,
        ownerKind: 'annotation',
        ownerId: id,
        quoteIndex: 0,
        quote: payload.anchor.quote,
        page: payload.anchor.page,
        rects,
        prefix: payload.anchor.prefix,
        suffix: payload.anchor.suffix,
        charStart: payload.anchor.charStart,
        charEnd: payload.anchor.charEnd,
        method: payload.anchor.method,
        confidence: payload.anchor.confidence,
        createdAt,
        updatedAt: createdAt,
        orphanedAt: null,
      },
    };

    store().push(record);
    return cloneRecord(record);
  }

  const result = await invoke<AnnotationResult>('annotation_create', payload);
  return result.annotation;
}

/** Updates the colour and/or Markdown body; omitted fields stay as stored. */
export async function updateAnnotation(input: AnnotationUpdatePayload): Promise<AnnotationRecord> {
  const payload = parseUpdatePayload(input);

  if (!isTauriRuntime()) {
    const record = store().find((candidate) => candidate.id === payload.id);
    if (record === undefined) {
      throw new IpcError({
        code: 'E_NOT_FOUND',
        message: `No annotation with id ${payload.id}.`,
      });
    }

    if (payload.color !== undefined) record.color = payload.color;
    if (payload.body !== undefined) {
      record.bodyMd = payload.body.trim().length === 0 ? null : payload.body;
    }
    record.updatedAt = nowIso();
    return cloneRecord(record);
  }

  const result = await invoke<AnnotationResult>('annotation_update', payload);
  return result.annotation;
}

/**
 * Moves one annotation and its anchor to the geometry a re-extraction found, or
 * marks the anchor an orphan when the quote could not be re-found.
 *
 * `annotation_update` is colour and body only by design, so the write path for
 * geometry is this command. Orphaning clears the anchor's page, rects, offsets
 * and confidence and stamps `orphanedAt`; the annotation keeps its own page and
 * rects so "Locate manually" starts from the last known spot.
 */
export async function reanchorAnnotation(
  input: AnnotationReanchorPayload,
): Promise<AnnotationRecord> {
  const payload = parseReanchorPayload(input);

  if (!isTauriRuntime()) {
    const record = store().find((candidate) => candidate.id === payload.id);
    if (record === undefined) {
      throw new IpcError({
        code: 'E_NOT_FOUND',
        message: `No annotation with id ${payload.id}.`,
      });
    }
    if (record.anchor === null) {
      throw new IpcError({
        code: 'E_VALIDATION',
        message: `Annotation ${payload.id} has no anchor to re-anchor.`,
      });
    }

    const updatedAt = nowIso();
    const anchor = payload.anchor;
    if (anchor === null) {
      record.anchor = {
        ...record.anchor,
        page: null,
        rects: [],
        charStart: null,
        charEnd: null,
        method: 'orphan',
        confidence: 0,
        updatedAt,
        orphanedAt: updatedAt,
      };
    } else {
      record.anchor = {
        ...record.anchor,
        page: anchor.page,
        rects: anchor.rects.map((rect) => ({ ...rect })),
        charStart: anchor.charStart,
        charEnd: anchor.charEnd,
        prefix: anchor.prefix,
        suffix: anchor.suffix,
        method: anchor.method,
        confidence: anchor.confidence,
        updatedAt,
        orphanedAt: null,
      };
      record.page = anchor.page;
      record.rects = anchor.rects.map((rect) => ({ ...rect }));
    }
    record.updatedAt = updatedAt;
    return cloneRecord(record);
  }

  const result = await invoke<AnnotationResult>('annotation_reanchor', payload);
  return result.annotation;
}

/** Hard-deletes one annotation (and the anchor it owns). */
export async function deleteAnnotation(id: string): Promise<AnnotationDeleteResult> {
  const payload = parseDeletePayload({ id });

  if (!isTauriRuntime()) {
    const index = store().findIndex((candidate) => candidate.id === payload.id);
    if (index === -1) {
      throw new IpcError({
        code: 'E_NOT_FOUND',
        message: `No annotation with id ${payload.id}.`,
      });
    }
    store().splice(index, 1);
    return { id: payload.id };
  }

  return invoke<AnnotationDeleteResult>('annotation_delete', payload);
}
