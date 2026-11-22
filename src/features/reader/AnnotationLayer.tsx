import {
  useRef,
  type CSSProperties,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
} from 'react';
import type { AnchorRect } from '../../lib/anchor/types';
import { rectToViewport } from '../../lib/readerViewport';
import type { AnnotationColor } from '../../services/contracts';
import {
  annotationAccessibleLabel,
  annotationColorSpec,
  interactiveRects,
  isPlainClick,
  type AnnotationColorSpec,
  type PointerPoint,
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
 * A highlight is a page-level control (UX section 5.3): every rect of an
 * annotation selects it with the pointer, while only the first rect is a
 * button with a name and a Tab stop, so a three-line highlight costs one Tab
 * rather than three. The container stays `pointer-events: none`; only the
 * rects take the pointer, and the text layer below keeps working for drags
 * that start elsewhere. Overlapping annotations resolve to the topmost rect,
 * which is the last one painted and therefore the click target.
 */
export function AnnotationLayer({
  annotations,
  scale,
  selectedId = null,
  onSelect,
}: AnnotationLayerProps) {
  /** The press behind the current gesture; a click ending a drag must not select. */
  const press = useRef<{ id: string; point: PointerPoint } | null>(null);

  if (annotations.length === 0) return null;

  const handlePointerDown = (id: string, event: PointerEvent<HTMLElement>): void => {
    // Recording only: cancelling pointerdown would break selecting the text
    // under a highlight by dragging from elsewhere.
    if (event.button !== 0) return;
    press.current = { id, point: { x: event.clientX, y: event.clientY } };
  };

  const handleClick = (id: string, event: MouseEvent<HTMLElement>): void => {
    const start = press.current;
    press.current = null;
    // No preventDefault: the click never claims the browser selection.
    if (start !== null && start.id === id) {
      if (!isPlainClick(start.point, { x: event.clientX, y: event.clientY })) return;
    }
    onSelect?.(id);
  };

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
        const className = selected
          ? 'pdf-annotation-hit pdf-annotation-hit--selected'
          : 'pdf-annotation-hit';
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
            onPointerDown={(event) => handlePointerDown(annotation.id, event)}
            onClick={(event) => handleClick(annotation.id, event)}
            onKeyDown={(event) => handleKeyDown(annotation.id, event)}
          />,
          ...others.map((rect, index) => (
            <span
              // The first rect already names this annotation for assistive
              // tech, so the other lines are pointer-only duplicates.
              key={`${annotation.id}-line-${index + 1}`}
              className={className}
              aria-hidden="true"
              tabIndex={-1}
              data-annotation-id={annotation.id}
              style={hitStyle(rect, scale, spec)}
              onPointerDown={(event) => handlePointerDown(annotation.id, event)}
              onClick={(event) => handleClick(annotation.id, event)}
            />
          )),
        ];
      })}
    </div>
  );
}
