import { describe, expect, it } from 'vitest';
import {
  ANNOTATION_COLORS,
  UNDO_WINDOW_MS,
  annotationColorSpec,
  annotationCountsBySection,
  annotationSortKey,
  compareAnnotations,
  excerpt,
  filterByColor,
  isOrphanedAnnotation,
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
