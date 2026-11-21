import type { AnchorRect } from '../../lib/anchor/types';
import { rectToViewport } from '../../lib/readerViewport';

export interface AnchorOverlayProps {
  /** Rects for the page this overlay sits in, in PDF points, top-left origin. */
  rects: readonly AnchorRect[];
  scale: number;
  /**
   * Increments on every claim jump. Each pulse span is keyed by it, so React
   * recreates the node and the CSS animation replays from the start.
   */
  pulseKey?: number | undefined;
}

/**
 * Draws anchor rectangles inside a page box. The page origin is 0 because the
 * overlay is absolutely positioned within the page; `rectToViewport` (pure and
 * unit-tested) is the single place page-point -> CSS-pixel conversion happens.
 *
 * The pulse rects are extra siblings rather than a class on the highlight: the
 * highlight persists after the pulse ends, and remounting the pulse is what
 * restarts the animation.
 */
export function AnchorOverlay({ rects, scale, pulseKey }: AnchorOverlayProps) {
  if (rects.length === 0) return null;

  const boxOf = (rect: AnchorRect) => {
    const box = rectToViewport(rect, { scale, pageOriginY: 0 });
    return { left: box.left, top: box.top, width: box.width, height: box.height };
  };

  return (
    <div className="pdf-anchors" aria-hidden="true">
      {rects.map((rect, index) => (
        <span key={`${rect.page}-${index}`} className="pdf-anchor" style={boxOf(rect)} />
      ))}

      {pulseKey === undefined
        ? null
        : rects.map((rect, index) => (
            <span
              key={`pulse-${pulseKey}-${index}`}
              className="pdf-anchor pdf-anchor--pulse"
              style={boxOf(rect)}
            />
          ))}
    </div>
  );
}
