/**
 * Pure model behind the reader's annotation layer, rail inspector and undo
 * toast (TASKS M3-01, M3-02).
 *
 * Nothing here touches React, the DOM or a service: colours, sort order,
 * filtering, the 5 s undo rule and section counts stay unit-testable.
 */

import type { AnnotationColor } from '../../services/contracts';

export interface AnnotationColorSpec {
  id: AnnotationColor;
  label: string;
  /** Translucent fill for the page overlay. */
  fill: string;
  /** Outline and swatch border. */
  outline: string;
  /** Solid dot used by the rail and the toolbar swatches. */
  dot: string;
}

const FALLBACK_COLOR: AnnotationColorSpec = {
  id: 'yellow',
  label: 'Yellow',
  fill: 'rgba(255, 229, 138, 0.3)',
  outline: 'rgba(255, 229, 138, 0.78)',
  dot: '#ffe58a',
};

/** The four highlight colours from UX section 8; purple stays accepted for old rows. */
export const ANNOTATION_COLORS: readonly AnnotationColorSpec[] = [
  FALLBACK_COLOR,
  {
    id: 'green',
    label: 'Green',
    fill: 'rgba(122, 214, 160, 0.3)',
    outline: 'rgba(122, 214, 160, 0.78)',
    dot: '#7ad6a0',
  },
  {
    id: 'blue',
    label: 'Blue',
    fill: 'rgba(122, 162, 247, 0.3)',
    outline: 'rgba(122, 162, 247, 0.78)',
    dot: '#7aa2f7',
  },
  {
    id: 'pink',
    label: 'Pink',
    fill: 'rgba(244, 154, 190, 0.3)',
    outline: 'rgba(244, 154, 190, 0.78)',
    dot: '#f49abe',
  },
  {
    id: 'purple',
    label: 'Purple',
    fill: 'rgba(190, 157, 255, 0.3)',
    outline: 'rgba(190, 157, 255, 0.78)',
    dot: '#be9dff',
  },
];

export function annotationColorSpec(color: AnnotationColor): AnnotationColorSpec {
  return ANNOTATION_COLORS.find((spec) => spec.id === color) ?? FALLBACK_COLOR;
}

/** The 5 s undo window that follows a deferred annotation delete. */
export const UNDO_WINDOW_MS = 5000;

export interface AnnotationRectSummary {
  page: number;
  y: number;
}

/**
 * The fields the model needs from an `AnnotationRecord`; the service record is
 * structurally assignable, and tests can build the minimum.
 */
export interface AnnotationSummary {
  id: string;
  page: number;
  color: AnnotationColor;
  createdAt: string;
  rects: readonly AnnotationRectSummary[];
  anchor: { method: string; rects: readonly AnnotationRectSummary[] } | null;
}

function rectsFor(annotation: AnnotationSummary): readonly AnnotationRectSummary[] {
  if (annotation.anchor !== null && annotation.anchor.rects.length > 0) {
    return annotation.anchor.rects;
  }
  return annotation.rects;
}

/**
 * Sort key: page, then the top of the first rectangle (so a rail reads down the
 * page), then creation time as a stable tie-break. An anchor without rects sorts
 * to the end of its page instead of vanishing.
 */
export function annotationSortKey(
  annotation: AnnotationSummary,
): readonly [page: number, y: number, createdAt: string] {
  const rects = rectsFor(annotation);
  let y = Number.POSITIVE_INFINITY;
  for (const rect of rects) {
    if (rect.y < y) y = rect.y;
  }
  return [annotation.page, y, annotation.createdAt];
}

function compareTuple(
  a: readonly [number, number, string],
  b: readonly [number, number, string],
): number {
  if (a[0] !== b[0]) return a[0] - b[0];
  if (a[1] !== b[1]) return a[1] - b[1];
  return a[2].localeCompare(b[2]);
}

/** Page-then-position order shared by the rail, the inspector and the service. */
export function compareAnnotations(a: AnnotationSummary, b: AnnotationSummary): number {
  return compareTuple(annotationSortKey(a), annotationSortKey(b));
}

/** `all` keeps every annotation; otherwise only the chosen colour. */
export function filterByColor<T extends { color: AnnotationColor }>(
  annotations: readonly T[],
  color: AnnotationColor | 'all',
): T[] {
  if (color === 'all') return [...annotations];
  return annotations.filter((annotation) => annotation.color === color);
}

/**
 * The rows belonging to one source. Every annotation carries its `sourceId`, so
 * switching papers can derive the visible set at once instead of showing the
 * previous paper's highlights until the new load resolves.
 */
export function annotationsForSource<T extends { sourceId: string }>(
  rows: readonly T[],
  sourceId: string,
): T[] {
  return rows.filter((row) => row.sourceId === sourceId);
}

export interface UndoWindow {
  remainingMs: number;
  expired: boolean;
  /** 0 at the delete, 1 when the window closes. */
  progress: number;
}

/** The 5 s undo rule as pure arithmetic so the toast can tick without timers. */
export function undoWindow(now: number, deletedAt: number): UndoWindow {
  const elapsed = Math.max(0, now - deletedAt);
  const remainingMs = Math.max(0, UNDO_WINDOW_MS - elapsed);
  return {
    remainingMs,
    expired: remainingMs === 0,
    progress: Math.min(1, elapsed / UNDO_WINDOW_MS),
  };
}

/**
 * An annotation the reader cannot jump to: its anchor was removed, the resolver
 * stored it as `orphan`, or the resolver produced no rectangles.
 */
export function isOrphanedAnnotation(annotation: Pick<AnnotationSummary, 'anchor'>): boolean {
  if (annotation.anchor === null) return true;
  return annotation.anchor.method === 'orphan' || annotation.anchor.rects.length === 0;
}

/** First words of a quote or note body, for the inspector row. */
export function excerpt(text: string | null | undefined, maxWords = 9): string {
  const words = (text ?? '')
    .trim()
    .split(/\s+/)
    .filter((word) => word.length > 0);
  if (words.length === 0) return '';
  const head = words.slice(0, Math.max(1, maxWords)).join(' ');
  return words.length > maxWords ? `${head}…` : head;
}

/**
 * Accessible name for a highlight, shared by the page hit target and the rail
 * row so both describe the same thing. A quote that is missing or empty leaves
 * the page alone rather than adding empty quotes.
 */
export function annotationAccessibleLabel(page: number, quote?: string | null): string {
  const short = excerpt(quote, 12);
  return short.length === 0 ? `Highlight, page ${page}` : `Highlight, page ${page}: "${short}"`;
}

/** One annotation's rects split into its single hit target and its siblings. */
export interface InteractiveRects<T> {
  /** The rect carrying the annotation's one Tab stop and accessible name. */
  first: T | null;
  /** The remaining rects: clickable for the same annotation, out of the Tab order. */
  others: readonly T[];
}

/**
 * Split rects so a multi-line highlight is one keyboard stop. Every line stays
 * a pointer target, but only the first is named and focusable; otherwise a
 * three-line highlight would cost three Tabs.
 */
export function interactiveRects<T>(rects: readonly T[]): InteractiveRects<T> {
  const [first, ...others] = rects;
  return { first: first ?? null, others };
}

/** A pointer press or release, in client (viewport) coordinates. */
export interface PointerPoint {
  x: number;
  y: number;
}

/** Movement beyond this many CSS pixels makes a press a drag, not a click. */
export const CLICK_DRAG_THRESHOLD_PX = 4;

/**
 * The press point a click gesture is measured from.
 *
 * Pointer and mouse events report `clientX`/`clientY` in client (CSS) pixels,
 * and the release passed to `isPlainClick` is in that same space, so the press
 * must stay there too. Scaling or offsetting it into page points here would
 * shift every press by the page origin and divide by the zoom, making a still
 * click look like a drag and killing highlight selection.
 */
export function pressPointFrom(event: {
  readonly clientX: number;
  readonly clientY: number;
}): PointerPoint {
  return { x: event.clientX, y: event.clientY };
}

/**
 * True when press and release stayed inside the click threshold on both axes.
 * The annotation layer uses it so a text-selection drag that ends on a
 * highlight does not also select that highlight.
 */
export function isPlainClick(
  start: PointerPoint,
  end: PointerPoint,
  threshold = CLICK_DRAG_THRESHOLD_PX,
): boolean {
  return Math.abs(end.x - start.x) <= threshold && Math.abs(end.y - start.y) <= threshold;
}

/** A highlight rectangle in page points; `AnchorRect` is assignable to it. */
export interface HitRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** One painted annotation and the rectangles it owns on the hit-tested page. */
export interface AnnotationHitCandidate {
  id: string;
  rects: readonly HitRect[];
}

/** True when a page-space point falls inside a rectangle (edges inclusive). */
export function rectContainsPoint(rect: HitRect, point: PointerPoint): boolean {
  return (
    point.x >= rect.x &&
    point.x <= rect.x + rect.w &&
    point.y >= rect.y &&
    point.y <= rect.y + rect.h
  );
}

/**
 * Annotations under a page-space point, topmost first. Paint order is the
 * stacking order, so the last annotation painted is the one the pointer sees;
 * overlapping highlights therefore need a click cycle to reach the ones below.
 */
export function annotationsAtPoint<T extends AnnotationHitCandidate>(
  annotations: readonly T[],
  point: PointerPoint,
): T[] {
  const hits: T[] = [];
  for (let index = annotations.length - 1; index >= 0; index -= 1) {
    const annotation = annotations[index];
    if (annotation === undefined) continue;
    if (annotation.rects.some((rect) => rectContainsPoint(rect, point))) hits.push(annotation);
  }
  return hits;
}

/**
 * Which stacked annotation a click selects. The topmost is the first choice;
 * when the current selection is already part of the stack, the next one down
 * wins (wrapping at the bottom), so repeated clicks on an overlap cycle through
 * every highlight instead of being stuck on the top rectangle.
 */
export function cycleAnnotationHit(
  ids: readonly string[],
  currentId: string | null,
): string | null {
  if (ids.length === 0) return null;
  const index = currentId === null ? -1 : ids.indexOf(currentId);
  if (index < 0) return ids[0] ?? null;
  return ids[(index + 1) % ids.length] ?? null;
}

/**
 * How many annotations fall under each section, attributing a page to the last
 * section that starts at or before it. Annotations before the first section
 * count toward the first section so the footer total still adds up.
 */
export function annotationCountsBySection(
  sections: readonly { id: string; page: number }[],
  annotations: readonly { page: number }[],
): Record<string, number> {
  const counts: Record<string, number> = {};
  const first = sections[0];
  if (first === undefined) return counts;

  for (const annotation of annotations) {
    let owner = first.id;
    for (const section of sections) {
      if (section.page > annotation.page) break;
      owner = section.id;
    }
    counts[owner] = (counts[owner] ?? 0) + 1;
  }

  return counts;
}
