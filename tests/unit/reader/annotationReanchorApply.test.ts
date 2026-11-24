/**
 * Persisting one re-anchoring plan (M8-05).
 *
 * The interesting behaviour is failure isolation: a rejected write must not
 * lose the records the other writes returned, and an empty plan must not call
 * the service at all. The shape of what goes over IPC is pinned here because the
 * reader must not hand `annotation_reanchor` fields the Rust command rejects.
 */

import { describe, expect, it, vi } from 'vitest';
import type {
  AnnotationReanchorPlan,
  AnnotationReanchorUpdate,
} from '../../../src/features/reader/annotationReanchor';
import { applyAnnotationReanchor } from '../../../src/features/reader/annotationReanchorApply';
import type { AnnotationRecord, AnnotationReanchorPayload } from '../../../src/services/contracts';

function recordFor(id: string): AnnotationRecord {
  return {
    id,
    sourceId: 'source-1',
    anchorId: `anchor-${id}`,
    kind: 'highlight',
    color: 'yellow',
    page: 3,
    rects: [{ page: 3, x: 10, y: 20, w: 30, h: 12 }],
    bodyMd: null,
    createdAt: '2026-11-21T09:00:00.000Z',
    updatedAt: '2026-11-21T09:00:00.000Z',
    anchor: null,
  };
}

function updateFor(annotationId: string): AnnotationReanchorUpdate {
  return {
    annotationId,
    page: 3,
    rects: [{ page: 3, x: 10, y: 20, w: 30, h: 12 }],
    charStart: 100,
    charEnd: 120,
    prefix: 'before ',
    suffix: ' after',
    method: 'context',
    confidence: 0.8,
  };
}

const PLAN: AnnotationReanchorPlan = {
  updates: [updateFor('ann-1')],
  orphans: [{ annotationId: 'ann-2', reason: 'no-exact' }],
};

describe('applyAnnotationReanchor', () => {
  it('sends the plan geometry for updates and a null anchor for orphans', async () => {
    const calls: AnnotationReanchorPayload[] = [];
    const reanchor = vi.fn((input: AnnotationReanchorPayload) => {
      calls.push(input);
      return Promise.resolve(recordFor(input.id));
    });

    const applied = await applyAnnotationReanchor(PLAN, { reanchor });

    expect(calls).toEqual([
      {
        id: 'ann-1',
        anchor: {
          page: 3,
          rects: [{ page: 3, x: 10, y: 20, w: 30, h: 12 }],
          charStart: 100,
          charEnd: 120,
          prefix: 'before ',
          suffix: ' after',
          method: 'context',
          confidence: 0.8,
        },
      },
      { id: 'ann-2', anchor: null },
    ]);
    expect(applied).toMatchObject({ moved: 1, orphaned: 1, failed: 0 });
    expect(applied.records.map((record) => record.id)).toEqual(['ann-1', 'ann-2']);
  });

  it('keeps the other records when one write rejects', async () => {
    const reanchor = vi.fn((input: AnnotationReanchorPayload) => {
      if (input.id === 'ann-2') return Promise.reject(new Error('write refused'));
      return Promise.resolve(recordFor(input.id));
    });
    const plan: AnnotationReanchorPlan = {
      updates: [updateFor('ann-1'), updateFor('ann-3')],
      orphans: [{ annotationId: 'ann-2', reason: 'quote-missing' }],
    };

    const applied = await applyAnnotationReanchor(plan, { reanchor });

    expect(applied.failed).toBe(1);
    expect(applied.moved).toBe(2);
    expect(applied.orphaned).toBe(0);
    expect(applied.records.map((record) => record.id)).toEqual(['ann-1', 'ann-3']);
  });

  it('resolves an empty plan without calling the service', async () => {
    const reanchor = vi.fn((input: AnnotationReanchorPayload) =>
      Promise.resolve(recordFor(input.id)),
    );

    const applied = await applyAnnotationReanchor({ updates: [], orphans: [] }, { reanchor });

    expect(reanchor).not.toHaveBeenCalled();
    expect(applied).toEqual({ records: [], moved: 0, orphaned: 0, failed: 0 });
  });
});
