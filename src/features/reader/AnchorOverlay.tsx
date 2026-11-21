import type { AnchorRect } from '../../lib/anchor/types';
import { rectToViewport } from '../../lib/readerViewport';

export interface AnchorOverlayProps {
  /** Rects for the page this overlay sits in, in PDF points, top-left origin. */
  rects: readonly AnchorRect[];
  scale: number;
}

/**
 * Draws anchor rectangles inside a page box. The page origin is 0 because the
 * overlay is absolutely positioned within the page; `rectToViewport` (pure and
 * unit-tested) is the single place page-point -> CSS-pixel conversion happens.
 */
export function AnchorOverlay({ rects, scale }: AnchorOverlayProps) {
  if (rects.length === 0) return null;

  return (
    <div className="pdf-anchors" aria-hidden="true">
      {rects.map((rect, index) => {
        const box = rectToViewport(rect, { scale, pageOriginY: 0 });
        return (
          <span
            key={`${rect.page}-${index}`}
            className="pdf-anchor"
            style={{
              left: box.left,
              top: box.top,
              width: box.width,
              height: box.height,
            }}
          />
        );
      })}
    </div>
  );
}
