/**
 * Persistence for one re-anchoring plan (TASKS M8-05).
 *
 * `planAnnotationReanchor` decides what should move; this sends each write to
 * `annotation_reanchor` and reports what happened. A merge must not be gated on
 * this: a failed write leaves that highlight where it was and is counted, so the
 * recognised text still replaces the page text and the reader stays usable.
 *
 * The service import is replaceable so the unit test can drive the payloads and
 * the rejections without IPC. Nothing here logs quote text or throws.
 */

import type { AnnotationReanchorPlan } from './annotationReanchor';
import { reanchorAnnotation } from '../../services/annotations';
import type { AnnotationRecord } from '../../services/contracts';

export interface AppliedAnnotationReanchor {
  /** The records the service returned, in plan order. */
  records: AnnotationRecord[];
  /** Writes that moved an annotation and resolved. */
  moved: number;
  /** Writes that marked an annotation an orphan and resolved. */
  orphaned: number;
  /** Writes the service rejected; the stored rows keep their old geometry. */
  failed: number;
}

interface PendingWrite {
  kind: 'update' | 'orphan';
  result: Promise<AnnotationRecord>;
}

/**
 * Apply every update and orphan, best effort. Settles all writes before
 * returning, so one rejection never hides the records the others returned.
 */
export async function applyAnnotationReanchor(
  plan: AnnotationReanchorPlan,
  deps: { reanchor?: typeof reanchorAnnotation } = {},
): Promise<AppliedAnnotationReanchor> {
  const reanchor = deps.reanchor ?? reanchorAnnotation;

  const writes: PendingWrite[] = [
    ...plan.updates.map((update) => ({
      kind: 'update' as const,
      result: reanchor({
        id: update.annotationId,
        anchor: {
          page: update.page,
          rects: update.rects,
          charStart: update.charStart,
          charEnd: update.charEnd,
          prefix: update.prefix,
          suffix: update.suffix,
          method: update.method,
          confidence: update.confidence,
        },
      }),
    })),
    ...plan.orphans.map((orphan) => ({
      kind: 'orphan' as const,
      result: reanchor({ id: orphan.annotationId, anchor: null }),
    })),
  ];

  const settled = await Promise.allSettled(writes.map((write) => write.result));

  const records: AnnotationRecord[] = [];
  let moved = 0;
  let orphaned = 0;
  let failed = 0;

  settled.forEach((outcome, index) => {
    const write = writes[index];
    if (write === undefined) return;

    if (outcome.status === 'rejected') {
      failed += 1;
      return;
    }

    records.push(outcome.value);
    if (write.kind === 'update') moved += 1;
    else orphaned += 1;
  });

  return { records, moved, orphaned, failed };
}
