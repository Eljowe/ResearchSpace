import { describe, expect, it } from 'vitest';
import { pageTopOffsets, rectToViewport } from '../../../src/lib/readerViewport';

/**
 * The anchor overlay transform: a rect stored in PDF points (top-left origin)
 * must land at the documented CSS position for a given zoom and page origin.
 */
describe('rectToViewport (anchor overlay)', () => {
  it('places (x=100,y=200) on page 3 at the documented position', () => {
    // Three equal pages, 12 px gap: page 3 starts at 2 * (800 + 12) = 1624.
    const pageTops = pageTopOffsets([800, 800, 800], 12);
    expect(pageTops).toEqual([0, 812, 1624]);

    const rect = { x: 100, y: 200, w: 120, h: 18 };
    const box = rectToViewport(rect, { scale: 1.5, pageOriginY: pageTops[2] ?? 0 });

    expect(box).toEqual({
      left: 150,
      top: 1624 + 300,
      width: 180,
      height: 27,
    });
  });

  it('keeps a rect on page 1 independent of later page origins', () => {
    const box = rectToViewport({ x: 72, y: 96, w: 200, h: 12 }, { scale: 2, pageOriginY: 0 });
    expect(box).toEqual({ left: 144, top: 192, width: 400, height: 24 });
  });

  it('scales offsets before applying the page origin', () => {
    const box = rectToViewport({ x: 10, y: 10, w: 10, h: 10 }, { scale: 0.5, pageOriginY: 640 });
    expect(box).toEqual({ left: 5, top: 645, width: 5, height: 5 });
  });
});
