import type { AnchorRect } from '../../lib/anchor/types';
import { rectToViewport } from '../../lib/readerViewport';
import type { AnnotationColor } from '../../services/contracts';
import { annotationColorSpec } from './annotationModel';

/** One annotation's rectangles for a single page, in PDF points. */
export interface AnnotationPaint {
  id: string;
  color: AnnotationColor;
  rects: readonly AnchorRect[];
}

export interface AnnotationLayerProps {
  annotations: readonly AnnotationPaint[];
  scale: number;
}

/**
 * Translucent highlight rectangles, one per annotation line, using the same
 * page-point -> CSS-pixel transform as `AnchorOverlay`. The layer is
 * `aria-hidden` and pointer-events: none: the rail's inspector is the keyboard
 * path to an annotation, matching UX section 5.3.
 */
export function AnnotationLayer({ annotations, scale }: AnnotationLayerProps) {
  if (annotations.length === 0) return null;

  return (
    <div className="pdf-anchors" aria-hidden="true">
      {annotations.flatMap((annotation) => {
        const spec = annotationColorSpec(annotation.color);
        return annotation.rects.map((rect, index) => {
          const box = rectToViewport(rect, { scale, pageOriginY: 0 });
          return (
            <span
              // Annotation ids are unique per page; the index covers multi-line
              // rects on one page.
              key={`${annotation.id}-${index}`}
              style={{
                position: 'absolute',
                left: box.left,
                top: box.top,
                width: box.width,
                height: box.height,
                borderRadius: 2,
                background: spec.fill,
                outline: `1px solid ${spec.outline}`,
                mixBlendMode: 'multiply',
              }}
            />
          );
        });
      })}
    </div>
  );
}
