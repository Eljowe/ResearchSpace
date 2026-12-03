import { type CSSProperties, type KeyboardEvent } from 'react';
import type { AnchorRect } from '../../lib/anchor/types';
import { rectToViewport } from '../../lib/readerViewport';
import type { AnnotationColor } from '../../services/contracts';
import {
  annotationAccessibleLabel,
  annotationColorSpec,
  interactiveRects,
  type AnnotationColorSpec,
} from './annotationModel';

/** One annotation's rectangles for a single page, in PDF points. */
export interface AnnotationPaint {
  id: string;
  color: AnnotationColor;
  rects: readonly AnchorRect[];
  /** The annotated quote; names the hit target for assistive tech. */
  quote: string;
}

export interface AnnotationLayerProps {
  annotations: readonly AnnotationPaint[];
  scale: number;
  /** The annotation the rail inspector is editing, outlined on the page. */
  selectedId?: string | null | undefined;
  /** The annotation under the pointer, outlined like a hover. */
  hoveredId?: string | null | undefined;
  /** Selects one annotation; the rail inspector opens its editor. */
  onSelect?: ((id: string) => void) | undefined;
}

/** Geometry and the outline colours the stylesheet switches on hover/selection. */
function hitStyle(rect: AnchorRect, scale: number, spec: AnnotationColorSpec): CSSProperties {
  const box = rectToViewport(rect, { scale, pageOriginY: 0 });
  return {
    left: box.left,
    top: box.top,
    width: box.width,
    height: box.height,
    background: spec.fill,
    // Custom properties carry the colour into CSS, which owns the outline
    // width so hover, focus and selected can strengthen it.
    '--annotation-outline': spec.outline,
    '--annotation-outline-strong': spec.dot,
  } as CSSProperties; // custom properties are valid inline styles but untyped
}

/**
 * Translucent highlight rectangles, one per annotation line, using the same
 * page-point -> CSS-pixel transform as `AnchorOverlay`.
 *
 * A highlight is a page-level control (UX section 5.3), but the paint itself is
 * not the hit target: every rect is `pointer-events: none`, so a drag that
 * starts on a highlight still selects the text under it. The page container
 * hit-tests the click point against these rectangles (and reports which one the
 * pointer is over), which also lets overlapping highlights cycle on repeated
 * clicks. Only the first rect of an annotation is a button with a name and a
 * Tab stop, so a three-line highlight costs one Tab rather than three.
 */
export function AnnotationLayer({
  annotations,
  scale,
  selectedId = null,
  hoveredId = null,
  onSelect,
}: AnnotationLayerProps) {
  if (annotations.length === 0) return null;

  const handleKeyDown = (id: string, event: KeyboardEvent<HTMLElement>): void => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    // Space would otherwise scroll the viewer under the focused highlight.
    event.stopPropagation();
    onSelect?.(id);
  };

  return (
    <div className="pdf-anchors pdf-annotation-layer">
      {annotations.flatMap((annotation) => {
        const spec = annotationColorSpec(annotation.color);
        const { first, others } = interactiveRects(annotation.rects);
        if (first === null) return [];

        const selected = annotation.id === selectedId;
        const hovered = annotation.id === hoveredId;
        const className = [
          'pdf-annotation-hit',
          hovered ? 'pdf-annotation-hit--hover' : '',
          selected ? 'pdf-annotation-hit--selected' : '',
        ]
          .filter((name) => name.length > 0)
          .join(' ');
        // The page comes from the rects actually painted here, so a
        // multi-page annotation still names the page its target sits on.
        const label = annotationAccessibleLabel(first.page, annotation.quote);

        return [
          <span
            // Annotation ids are unique per page; `-hit` marks the named rect.
            key={`${annotation.id}-hit`}
            className={className}
            role="button"
            tabIndex={0}
            aria-label={label}
            aria-current={selected ? 'true' : undefined}
            data-annotation-id={annotation.id}
            style={hitStyle(first, scale, spec)}
            onKeyDown={(event) => handleKeyDown(annotation.id, event)}
          />,
          ...others.map((rect, index) => (
            <span
              // The first rect already names this annotation for assistive
              // tech, so the other lines are painted duplicates.
              key={`${annotation.id}-line-${index + 1}`}
              className={className}
              aria-hidden="true"
              tabIndex={-1}
              data-annotation-id={annotation.id}
              style={hitStyle(rect, scale, spec)}
            />
          )),
        ];
      })}
    </div>
  );
}
