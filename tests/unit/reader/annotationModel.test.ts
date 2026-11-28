import { describe, expect, it } from 'vitest';
import {
  ANNOTATION_COLORS,
  CLICK_DRAG_THRESHOLD_PX,
  UNDO_WINDOW_MS,
  annotationAccessibleLabel,
  annotationColorSpec,
  annotationCountsBySection,
  annotationsForSource,
  annotationSortKey,
  compareAnnotations,
  excerpt,
  filterByColor,
  interactiveRects,
  isOrphanedAnnotation,
  isPlainClick,
  undoWindow,
  type AnnotationSummary,
} from '../../../src/features/reader/annotationModel';

function summary(
  partial: Partial<AnnotationSummary> & Pick<AnnotationSummary, 'id'>,
): AnnotationSummary {
  return {
    page: 1,
    color: 'yellow',
    createdAt: '2026-11-21T10:00:00.000Z',
    rects: [{ page: 1, y: 100 }],
    anchor: { method: 'exact', rects: [{ page: 1, y: 100 }] },
    ...partial,
  };
}

describe('annotation colours', () => {
  it('pairs each of the four UX colours with a label and a swatch', () => {
    expect(ANNOTATION_COLORS.slice(0, 4).map((spec) => spec.id)).toEqual([
      'yellow',
      'green',
      'blue',
      'pink',
    ]);
    for (const spec of ANNOTATION_COLORS) {
      expect(spec.label.length).toBeGreaterThan(0);
      expect(spec.dot).toMatch(/^#/);
      expect(spec.fill).toContain('rgba');
    }
  });

  it('resolves every colour to its own spec and falls back deterministically', () => {
    expect(annotationColorSpec('green').label).toBe('Green');
    expect(annotationColorSpec('purple').id).toBe('purple');
    // The fallback exists for a row written by an older build; unused values
    // still return a usable style.
    expect(annotationColorSpec('yellow')).toBe(ANNOTATION_COLORS[0]);
  });
});

describe('annotation ordering', () => {
  it('sorts by page, then the top of the anchor rects, then creation time', () => {
    const a = summary({
      id: 'a',
      page: 2,
      rects: [{ page: 2, y: 300 }],
      anchor: { method: 'exact', rects: [{ page: 2, y: 300 }] },
    });
    const b = summary({
      id: 'b',
      page: 1,
      rects: [{ page: 1, y: 500 }],
      anchor: { method: 'exact', rects: [{ page: 1, y: 500 }] },
    });
    const c = summary({ id: 'c', page: 2, rects: [{ page: 2, y: 100 }] });

    expect(annotationSortKey(c)).toEqual([2, 100, c.createdAt]);
    expect([a, b, c].sort(compareAnnotations).map((item) => item.id)).toEqual(['b', 'c', 'a']);
  });

  it('sorts an annotation without rects to the end of its page', () => {
    const anchorless = summary({ id: 'none', anchor: null, rects: [] });
    const anchored = summary({ id: 'some', page: 1, rects: [{ page: 1, y: 50 }] });

    expect(compareAnnotations(anchored, anchorless)).toBeLessThan(0);
    expect(annotationSortKey(anchorless)[1]).toBe(Number.POSITIVE_INFINITY);
  });
});

describe('filterByColor', () => {
  const rows = [
    summary({ id: 'y', color: 'yellow' }),
    summary({ id: 'g', color: 'green' }),
    summary({ id: 'p', color: 'pink' }),
  ];

  it('keeps everything for all and only the chosen colour otherwise', () => {
    expect(filterByColor(rows, 'all').map((row) => row.id)).toEqual(['y', 'g', 'p']);
    expect(filterByColor(rows, 'green').map((row) => row.id)).toEqual(['g']);
    expect(filterByColor(rows, 'blue')).toEqual([]);
  });

  it('does not mutate the input', () => {
    const filtered = filterByColor(rows, 'yellow');
    filtered.pop();
    expect(rows).toHaveLength(3);
  });
});

describe('annotationsForSource', () => {
  it('keeps only rows tagged for the open paper', () => {
    const rows = [
      { id: 'a', sourceId: 'src-1' },
      { id: 'b', sourceId: 'src-2' },
      { id: 'c', sourceId: 'src-1' },
    ];

    expect(annotationsForSource(rows, 'src-1').map((row) => row.id)).toEqual(['a', 'c']);
    expect(annotationsForSource(rows, 'src-3')).toEqual([]);
  });
});

describe('undoWindow', () => {
  const deletedAt = 1_000_000;

  it('starts full, ticks down and expires exactly at five seconds', () => {
    expect(undoWindow(deletedAt, deletedAt)).toEqual({
      remainingMs: UNDO_WINDOW_MS,
      expired: false,
      progress: 0,
    });
    expect(undoWindow(deletedAt + 2_500, deletedAt)).toEqual({
      remainingMs: 2_500,
      expired: false,
      progress: 0.5,
    });
    expect(undoWindow(deletedAt + UNDO_WINDOW_MS, deletedAt)).toEqual({
      remainingMs: 0,
      expired: true,
      progress: 1,
    });
    expect(undoWindow(deletedAt + 60_000, deletedAt).expired).toBe(true);
  });

  it('treats a clock before the delete as not yet started', () => {
    expect(undoWindow(deletedAt - 500, deletedAt)).toEqual({
      remainingMs: UNDO_WINDOW_MS,
      expired: false,
      progress: 0,
    });
  });
});

describe('isOrphanedAnnotation', () => {
  it('flags a missing anchor, the orphan method and empty rects', () => {
    expect(isOrphanedAnnotation({ anchor: null })).toBe(true);
    expect(isOrphanedAnnotation({ anchor: { method: 'orphan', rects: [] } })).toBe(true);
    expect(isOrphanedAnnotation({ anchor: { method: 'exact', rects: [] } })).toBe(true);
    expect(isOrphanedAnnotation({ anchor: { method: 'exact', rects: [{ page: 1, y: 10 }] } })).toBe(
      false,
    );
  });
});

describe('annotationCountsBySection', () => {
  const sections = [
    { id: 'intro', page: 1 },
    { id: 'method', page: 3 },
    { id: 'results', page: 6 },
  ];

  it('attributes each page to the last section that starts at or before it', () => {
    const counts = annotationCountsBySection(sections, [
      { page: 1 },
      { page: 2 },
      { page: 3 },
      { page: 5 },
      { page: 6 },
    ]);
    expect(counts).toEqual({ intro: 2, method: 2, results: 1 });
  });

  it('counts annotations before the first section toward the first section', () => {
    expect(annotationCountsBySection(sections, [{ page: 0 }])).toEqual({ intro: 1 });
  });

  it('returns no counts without sections', () => {
    expect(annotationCountsBySection([], [{ page: 1 }])).toEqual({});
  });
});

describe('interactiveRects', () => {
  it('keeps the first rect as the named target and lists the rest in order', () => {
    const rects = ['line-1', 'line-2', 'line-3'];
    const { first, others } = interactiveRects(rects);

    expect(first).toBe('line-1');
    expect(others).toEqual(['line-2', 'line-3']);
  });

  it('gives a single-rect annotation one target and no siblings', () => {
    expect(interactiveRects(['only'])).toEqual({ first: 'only', others: [] });
  });

  it('has no target when an annotation has no rects on a page', () => {
    expect(interactiveRects([])).toEqual({ first: null, others: [] });
  });
});

describe('isPlainClick', () => {
  it('accepts a press and release up to the drag threshold on both axes', () => {
    const start = { x: 100, y: 200 };

    expect(isPlainClick(start, start)).toBe(true);
    expect(isPlainClick(start, { x: 100 + CLICK_DRAG_THRESHOLD_PX, y: 200 })).toBe(true);
    expect(isPlainClick(start, { x: 100, y: 200 - CLICK_DRAG_THRESHOLD_PX })).toBe(true);
  });

  it('rejects a drag past the threshold on either axis', () => {
    const start = { x: 100, y: 200 };

    expect(isPlainClick(start, { x: 100 + CLICK_DRAG_THRESHOLD_PX + 1, y: 200 })).toBe(false);
    expect(isPlainClick(start, { x: 100, y: 200 + CLICK_DRAG_THRESHOLD_PX + 1 })).toBe(false);
    // Both axes are compared: a diagonal drag still counts, and the boundary
    // itself is a click.
    expect(isPlainClick(start, { x: 103, y: 203 }, 4)).toBe(true);
    expect(isPlainClick(start, { x: 104, y: 204 }, 4)).toBe(true);
    expect(isPlainClick(start, { x: 105, y: 205 }, 4)).toBe(false);
  });

  it('honours a caller-supplied threshold', () => {
    const start = { x: 0, y: 0 };
    expect(isPlainClick(start, { x: 9, y: 0 }, 10)).toBe(true);
    expect(isPlainClick(start, { x: 9, y: 0 }, 8)).toBe(false);
  });
});

describe('annotationAccessibleLabel', () => {
  it('names the page and the opening words of the quote', () => {
    expect(annotationAccessibleLabel(4, 'one two three')).toBe(
      'Highlight, page 4: "one two three"',
    );
  });

  it('falls back to the page alone when the quote is missing or blank', () => {
    expect(annotationAccessibleLabel(2, null)).toBe('Highlight, page 2');
    expect(annotationAccessibleLabel(2, '   ')).toBe('Highlight, page 2');
    expect(annotationAccessibleLabel(2)).toBe('Highlight, page 2');
  });

  it('truncates a long quote the way the inspector row does', () => {
    const quote = Array.from({ length: 13 }, (_, index) => `w${index + 1}`).join(' ');
    expect(annotationAccessibleLabel(1, quote)).toMatch(/…"$/);
  });
});

describe('excerpt', () => {
  it('keeps the first words and marks truncation', () => {
    expect(excerpt('one two three', 10)).toBe('one two three');
    expect(excerpt('one two three four five', 3)).toBe('one two three…');
  });

  it('handles empty and null text', () => {
    expect(excerpt(null)).toBe('');
    expect(excerpt('   ')).toBe('');
  });
});
