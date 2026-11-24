/**
 * The re-anchoring plan for one paper's annotations (TASKS M8-05).
 *
 * After a re-extraction, or after OCR fills the thin pages of a mixed PDF, every
 * stored offset is suspect: the words are not. `planAnnotationReanchor` runs the
 * pure `reanchor` of `src/lib/anchor/reanchor.ts` over the annotations that have
 * a located anchor and splits the result into writes and orphans, so the caller
 * can hand each one to `annotation_reanchor` and report what happened.
 *
 * Nothing here touches React, the DOM or a service. The second run over an
 * already re-anchored record is a no-op: a match whose geometry equals the
 * stored geometry is not an update.
 */

import { reanchor, type StoredAnchor } from '../../lib/anchor/reanchor';
import type { AnchorRect, DocIndex } from '../../lib/anchor/types';
import type { AnnotationRecord } from '../../services/contracts';

/** The geometry one re-anchored annotation's rows take. */
export interface AnnotationReanchorUpdate {
  annotationId: string;
  page: number;
  rects: AnchorRect[];
  charStart: number;
  charEnd: number;
  prefix: string;
  suffix: string;
  method: 'exact' | 'context';
  confidence: number;
}

export interface AnnotationReanchorPlan {
  updates: AnnotationReanchorUpdate[];
  orphans: Array<{ annotationId: string; reason: string }>;
}

function sameRects(a: readonly AnchorRect[], b: readonly AnchorRect[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((rect, index) => {
    const other = b[index];
    return (
      other !== undefined &&
      rect.page === other.page &&
      rect.x === other.x &&
      rect.y === other.y &&
      rect.w === other.w &&
      rect.h === other.h
    );
  });
}

/**
 * The stored anchor as `reanchor` expects it, or null when the annotation has
 * nothing to re-find: no anchor row, an anchor already marked orphan, or one
 * persisted without char offsets.
 */
function storedAnchorFor(annotation: AnnotationRecord): StoredAnchor | null {
  const anchor = annotation.anchor;
  if (anchor === null) return null;
  if (anchor.method === 'orphan') return null;
  if (anchor.charStart === null || anchor.charEnd === null) return null;

  return {
    sourceId: annotation.sourceId,
    page: anchor.page,
    rects: anchor.rects,
    quote: anchor.quote,
    prefix: anchor.prefix,
    suffix: anchor.suffix,
    method: anchor.method,
    confidence: anchor.confidence,
    charStart: anchor.charStart,
    charEnd: anchor.charEnd,
    sectionId: anchor.sectionId,
  };
}

/**
 * Plan the writes that keep every annotation attached to its quote in `next`.
 *
 * Only `exact` and `context` matches are written; `fuzzy` is a first-resolution
 * outcome, not a re-anchoring one. Annotations the new extraction cannot
 * re-find are reported as orphans with `reanchor`'s reason, never dropped.
 */
export function planAnnotationReanchor(
  annotations: readonly AnnotationRecord[],
  next: DocIndex,
  now?: Date,
): AnnotationReanchorPlan {
  const updates: AnnotationReanchorUpdate[] = [];
  const orphans: AnnotationReanchorPlan['orphans'] = [];

  for (const annotation of annotations) {
    const stored = storedAnchorFor(annotation);
    if (stored === null) continue;

    const outcome = reanchor(stored, next, { now });
    if (outcome.status === 'orphan') {
      orphans.push({ annotationId: annotation.id, reason: outcome.reason });
      continue;
    }

    const { match } = outcome;
    const unchanged =
      match.page === stored.page &&
      match.charStart === stored.charStart &&
      match.charEnd === stored.charEnd &&
      sameRects(match.rects, stored.rects);
    if (unchanged) continue;

    updates.push({
      annotationId: annotation.id,
      page: match.page,
      rects: match.rects,
      charStart: match.charStart,
      charEnd: match.charEnd,
      prefix: match.prefix,
      suffix: match.suffix,
      method: outcome.method,
      confidence: match.confidence,
    });
  }

  return { updates, orphans };
}
