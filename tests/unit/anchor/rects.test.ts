import { describe, expect, it } from 'vitest';
import { rectsForRange } from '../../../src/lib/anchor/rects';
import type {
  AnchorRect,
  LayoutItem,
  PageLayout,
  PaperLayout,
} from '../../../src/lib/anchor/types';

function makeItem(
  overrides: Partial<LayoutItem> & Pick<LayoutItem, 'charStart' | 'charEnd'>,
): LayoutItem {
  return {
    page: 1,
    x: 72,
    y: 100,
    w: 100,
    h: 10,
    str: 'text',
    fontSize: 10,
    bold: false,
    ...overrides,
  };
}

function makeLayout(items: LayoutItem[], pageCount = 2): PaperLayout {
  const pages: PageLayout[] = Array.from({ length: pageCount }, (_, index) => ({
    page: index + 1,
    width: 595,
    height: 842,
  }));
  return { pageCount, pages, items };
}

describe('rectsForRange', () => {
  it('unions items on one line into a single padded rect', () => {
    const layout = makeLayout([
      makeItem({ charStart: 0, charEnd: 10, x: 72, w: 40 }),
      makeItem({ charStart: 10, charEnd: 20, x: 115, w: 60 }),
    ]);

    expect(rectsForRange(layout, 0, 20)).toEqual([{ page: 1, x: 71, y: 99, w: 105, h: 12 }]);
  });

  it('applies exactly 1 pt of padding', () => {
    const layout = makeLayout([
      makeItem({ charStart: 0, charEnd: 10, x: 100, y: 200, w: 50, h: 12 }),
    ]);

    expect(rectsForRange(layout, 0, 10)).toEqual([{ page: 1, x: 99, y: 199, w: 52, h: 14 }]);
  });

  it('returns one rect per line and sorts them by y', () => {
    const layout = makeLayout([
      makeItem({ charStart: 20, charEnd: 30, y: 300 }),
      makeItem({ charStart: 0, charEnd: 10, y: 100 }),
      makeItem({ charStart: 10, charEnd: 20, y: 140 }),
    ]);

    const rects = rectsForRange(layout, 0, 30);

    expect(rects).toHaveLength(3);
    expect(rects.map((rect) => rect.y)).toEqual([99, 139, 299]);
  });

  it('starts a new line only past half the font size', () => {
    const sameLine = makeLayout([
      makeItem({ charStart: 0, charEnd: 10, y: 100 }),
      makeItem({ charStart: 10, charEnd: 20, y: 104 }),
    ]);
    const nextLine = makeLayout([
      makeItem({ charStart: 0, charEnd: 10, y: 100 }),
      makeItem({ charStart: 10, charEnd: 20, y: 106 }),
    ]);

    expect(rectsForRange(sameLine, 0, 20)).toHaveLength(1);
    expect(rectsForRange(nextLine, 0, 20)).toHaveLength(2);
  });

  it('keeps pages apart and sorts by page first', () => {
    const layout = makeLayout([
      makeItem({ page: 2, charStart: 10, charEnd: 20, y: 100 }),
      makeItem({ page: 1, charStart: 0, charEnd: 10, y: 400 }),
    ]);

    const rects = rectsForRange(layout, 0, 20);

    expect(rects.map((rect) => rect.page)).toEqual([1, 2]);
  });

  it('produces multiple rects for a span over several lines', () => {
    const layout = makeLayout([
      makeItem({ charStart: 0, charEnd: 10, y: 100 }),
      makeItem({ charStart: 10, charEnd: 20, y: 120 }),
      makeItem({ charStart: 20, charEnd: 30, y: 140 }),
    ]);

    const rects = rectsForRange(layout, 5, 25);

    expect(rects).toHaveLength(3);
    // The edge lines are clamped to the selected half of their item; the
    // middle line is fully covered.
    expect(rects[0]?.w).toBe(52);
    expect(rects[1]?.w).toBe(102);
    expect(rects[2]?.w).toBe(52);
  });

  it('selects only items that overlap the range', () => {
    const layout = makeLayout([
      makeItem({ charStart: 0, charEnd: 10, y: 100 }),
      makeItem({ charStart: 10, charEnd: 20, y: 120 }),
      makeItem({ charStart: 20, charEnd: 30, y: 140 }),
    ]);

    expect(rectsForRange(layout, 5, 15)).toHaveLength(2);
    // charEnd === start and charStart === end are both excluded.
    expect(rectsForRange(layout, 10, 20)).toHaveLength(1);
  });

  it('returns nothing for an empty, reversed or unmatched range', () => {
    const layout = makeLayout([makeItem({ charStart: 0, charEnd: 10 })]);

    expect(rectsForRange(layout, 5, 5)).toEqual([]);
    expect(rectsForRange(layout, 8, 2)).toEqual([]);
    expect(rectsForRange(layout, 40, 60)).toEqual([]);
    expect(rectsForRange(makeLayout([]), 0, 10)).toEqual([]);
  });

  it('splits two columns that share a visual line instead of covering the gutter', () => {
    const layout = makeLayout([
      makeItem({ charStart: 0, charEnd: 10, x: 72, w: 220, y: 100 }),
      // A 38 pt gutter at font size 10 is far wider than any word space.
      makeItem({ charStart: 10, charEnd: 20, x: 330, w: 220, y: 100 }),
    ]);

    const rects = rectsForRange(layout, 0, 20);

    expect(rects).toHaveLength(2);
    expect(rects[0]).toMatchObject({ x: 71, w: 222 });
    expect(rects[1]).toMatchObject({ x: 329, w: 222 });
  });

  it('splits when the next column starts left again within the line tolerance', () => {
    const layout = makeLayout([
      makeItem({ charStart: 0, charEnd: 10, x: 300, w: 100, y: 100 }),
      makeItem({ charStart: 10, charEnd: 20, x: 72, w: 200, y: 103 }),
    ]);

    expect(rectsForRange(layout, 0, 20)).toHaveLength(2);
  });

  it('keeps a wide word space inside one line together', () => {
    const layout = makeLayout([
      makeItem({ charStart: 0, charEnd: 10, x: 72, w: 100, y: 100 }),
      // 18 pt at font size 10: under the two-font-size gutter threshold.
      makeItem({ charStart: 10, charEnd: 20, x: 190, w: 100, y: 100 }),
    ]);

    expect(rectsForRange(layout, 0, 20)).toHaveLength(1);
  });
});

type ItemSpec = Partial<LayoutItem> & Pick<LayoutItem, 'charStart' | 'charEnd'>;

interface SelectionCase {
  name: string;
  items: ItemSpec[];
  start: number;
  end: number;
  expected: AnchorRect[];
}

const selectionCases: SelectionCase[] = [
  {
    name: 'clamps a selection inside one authored line to the selected glyphs',
    items: [{ charStart: 10, charEnd: 20, x: 72, w: 100, str: 'abcdefghij' }],
    start: 12,
    end: 16,
    expected: [{ page: 1, x: 91, y: 99, w: 42, h: 12 }],
  },
  {
    name: 'keeps the full width when the selection covers the whole item',
    items: [{ charStart: 10, charEnd: 20, x: 72, w: 100, str: 'abcdefghij' }],
    start: 10,
    end: 20,
    expected: [{ page: 1, x: 71, y: 99, w: 102, h: 12 }],
  },
  {
    name: 'clamps only the edge lines of a multi-line selection',
    items: [
      { charStart: 0, charEnd: 10, y: 100, x: 72, w: 100, str: 'abcdefghij' },
      { charStart: 10, charEnd: 20, y: 120, x: 72, w: 100, str: 'klmnopqrst' },
      { charStart: 20, charEnd: 30, y: 140, x: 72, w: 100, str: 'uvwxyzABCD' },
    ],
    start: 5,
    end: 25,
    expected: [
      { page: 1, x: 121, y: 99, w: 52, h: 12 },
      { page: 1, x: 71, y: 119, w: 102, h: 12 },
      { page: 1, x: 71, y: 139, w: 52, h: 12 },
    ],
  },
  {
    name: 'excludes leading and trailing spaces from the rect',
    items: [{ charStart: 0, charEnd: 4, x: 72, w: 100, str: ' ab ' }],
    start: 0,
    end: 4,
    expected: [{ page: 1, x: 96, y: 99, w: 52, h: 12 }],
  },
  {
    name: 'keeps whitespace inside the selection',
    items: [{ charStart: 0, charEnd: 4, x: 72, w: 100, str: 'a b ' }],
    start: 0,
    end: 4,
    expected: [{ page: 1, x: 71, y: 99, w: 77, h: 12 }],
  },
  {
    name: 'yields nothing for an empty selection',
    items: [{ charStart: 0, charEnd: 10 }],
    start: 5,
    end: 5,
    expected: [],
  },
];

describe('rectsForRange selection clamping', () => {
  it.each(selectionCases)('$name', ({ items, start, end, expected }) => {
    const layout = makeLayout(items.map((item) => makeItem(item)));

    expect(rectsForRange(layout, start, end)).toEqual(expected);
  });
});
