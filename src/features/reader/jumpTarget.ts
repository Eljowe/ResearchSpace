/**
 * Click-to-jump geometry and live-region text (UX sections 7 and 18).
 *
 * Pure and synchronous: the component supplies the page offset in CSS pixels
 * and the rect's top in PDF points, and receives the scroll offset that
 * centres the passage.
 */

export interface JumpScrollInput {
  /** Anchor rect top in PDF points, relative to the top of its page. */
  rectTopOnPage: number;
  /** Page top inside the scroll container, in CSS pixels (already scaled). */
  pageTop: number;
  /** Current document zoom (CSS pixels per PDF point). */
  scale: number;
  /** Height of the scroll viewport in CSS pixels. */
  viewportHeight: number;
}

function finite(value: number, fallback: number): number {
  return Number.isFinite(value) ? value : fallback;
}

/**
 * Scroll offset that puts the rect's top at the vertical centre of the
 * viewport. Rects are a line or two tall, so centring the top reads as
 * centring the passage; the result never scrolls above the document start.
 */
export function jumpScrollTarget(input: JumpScrollInput): number {
  const scale = Math.max(0, finite(input.scale, 1)) || 1;
  const pageTop = Math.max(0, finite(input.pageTop, 0));
  const rectTop = Math.max(0, finite(input.rectTopOnPage, 0));
  const viewportHeight = Math.max(0, finite(input.viewportHeight, 0));

  return Math.max(0, pageTop + rectTop * scale - viewportHeight / 2);
}

export interface AnnouncementAnchor {
  page: number | null;
}

/**
 * Live-region text after a jump. `claimIndex` is zero-based; orphan anchors
 * have no page and get the "not found" phrasing instead.
 */
export function announcementFor(claimIndex: number, anchor: AnnouncementAnchor): string {
  const index = Math.max(0, Math.floor(finite(claimIndex, 0)));
  const number = index + 1;
  const page = anchor.page;

  if (page === null || !Number.isFinite(page) || page < 1) {
    return `Claim ${number}, quote not found`;
  }
  return `Claim ${number}, page ${Math.floor(page)}`;
}
