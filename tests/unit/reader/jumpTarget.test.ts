import { describe, expect, it } from 'vitest';
import { announcementFor, jumpScrollTarget } from '../../../src/features/reader/jumpTarget';

describe('jump scroll target', () => {
  it('centres the rect top in the viewport', () => {
    const target = jumpScrollTarget({
      rectTopOnPage: 300,
      pageTop: 1600,
      scale: 2,
      viewportHeight: 800,
    });

    expect(target).toBe(1800);
  });

  it('never scrolls above the document start', () => {
    const target = jumpScrollTarget({
      rectTopOnPage: 10,
      pageTop: 0,
      scale: 1,
      viewportHeight: 800,
    });

    expect(target).toBe(0);
  });

  it('falls back to scale 1 for a non-finite zoom and treats bad offsets as zero', () => {
    const target = jumpScrollTarget({
      rectTopOnPage: 100,
      pageTop: 200,
      scale: Number.NaN,
      viewportHeight: 200,
    });

    expect(target).toBe(200);
  });
});

describe('jump live-region announcement', () => {
  it('names the claim and page', () => {
    expect(announcementFor(0, { page: 4 })).toBe('Claim 1, page 4');
    expect(announcementFor(2, { page: 12 })).toBe('Claim 3, page 12');
  });

  it('reports an unresolved quote instead of inventing a page', () => {
    expect(announcementFor(1, { page: null })).toBe('Claim 2, quote not found');
  });
});
