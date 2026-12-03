import { useEffect, useMemo, useRef, useState, type MouseEvent, type PointerEvent } from 'react';
import type { AnchorRect, LayoutItem } from '../../lib/anchor/types';
import {
  buildTextLayerItems,
  renderPageToCanvas,
  type PdfDocument,
} from '../../services/pdf/render';
import type { ExtractionResult } from '../../services/pdf/schema';
import { AnchorOverlay } from './AnchorOverlay';
import { AnnotationLayer, type AnnotationPaint } from './AnnotationLayer';
import {
  annotationsAtPoint,
  cycleAnnotationHit,
  isPlainClick,
  pressPointFrom,
  type PointerPoint,
} from './annotationModel';
import { selectTextLayerItems } from './textLayer';

export interface PageSize {
  width: number;
  height: number;
}

/** A non-empty text selection inside one page, in viewport coordinates. */
export interface TextSelectionSnapshot {
  text: string;
  page: number;
  rect: { left: number; top: number; width: number; height: number };
}

export interface PageCanvasProps {
  doc: PdfDocument;
  pageNumber: number;
  /**
   * The document's extraction, replaced after an OCR pass. Only pages marked
   * `origin: 'ocr'` read their text layer from it; null until one exists.
   */
  extraction?: ExtractionResult | null;
  scale: number;
  /** CSS size of the page box; measured from the extracted page layout. */
  width: number;
  height: number;
  /** Anchor rects belonging to this page. */
  rects: readonly AnchorRect[];
  /** Increments to replay the highlight pulse on the anchor rects. */
  pulseKey?: number | undefined;
  /** Persisted annotation highlights belonging to this page. */
  annotations?: readonly AnnotationPaint[] | undefined;
  /** The annotation the rail inspector is editing. */
  selectedAnnotationId?: string | null | undefined;
  /** Selects a highlight clicked or activated on the page. */
  onSelectAnnotation?: ((id: string) => void) | undefined;
  onMeasured?: (pageNumber: number, dims: PageSize) => void;
}

function pixelRatio(): number {
  if (typeof window === 'undefined') return 1;
  return window.devicePixelRatio > 0 ? window.devicePixelRatio : 1;
}

/**
 * One mounted PDF page: canvas, selectable text layer and anchor overlay.
 *
 * The parent mounts this only for pages inside the window, so scrolling far
 * from a page releases its canvas. Render and text extraction are cancelled on
 * unmount; a failed page keeps its box and offers a retry instead of collapsing
 * the scroll geometry.
 */
export function PageCanvas({
  doc,
  pageNumber,
  extraction = null,
  scale,
  width,
  height,
  rects,
  pulseKey,
  annotations,
  selectedAnnotationId,
  onSelectAnnotation,
  onMeasured,
}: PageCanvasProps) {
  const pageRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [liveItems, setLiveItems] = useState<LayoutItem[]>([]);
  const [renderError, setRenderError] = useState<string | null>(null);
  const [textError, setTextError] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);
  /** The annotation under the pointer; the hit rects cannot track hover themselves. */
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  /**
   * The press behind the current gesture, in client/CSS pixels so it shares a
   * coordinate space with the click release; a click ending a drag must not
   * select.
   */
  const press = useRef<PointerPoint | null>(null);
  const painted = annotations ?? [];

  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    const canvas = canvasRef.current;

    if (canvas === null) return undefined;

    setRenderError(null);
    renderPageToCanvas(doc, pageNumber, canvas, scale, {
      signal: controller.signal,
      pixelRatio: pixelRatio(),
    })
      .then((result) => {
        if (!active) return;
        onMeasured?.(pageNumber, { width: result.width, height: result.height });
      })
      .catch((error: unknown) => {
        if (!active) return;
        setRenderError(error instanceof Error ? error.message : String(error));
      });

    return () => {
      active = false;
      controller.abort();
    };
  }, [doc, pageNumber, scale, retry, onMeasured]);

  useEffect(() => {
    let active = true;
    setTextError(null);

    buildTextLayerItems(doc, pageNumber)
      .then((items) => {
        if (active) setLiveItems(items);
      })
      .catch((error: unknown) => {
        if (!active) return;
        setLiveItems([]);
        setTextError(error instanceof Error ? error.message : String(error));
      });

    return () => {
      active = false;
    };
  }, [doc, pageNumber]);

  /**
   * Which layer supplies the spans. The live pdf.js runs are exact, so the
   * extraction is only read for a page marked `origin: 'ocr'`, whose live layer
   * is empty; there it is the recognised cache. Deriving this instead of
   * rebuilding inside the effect above keeps a replaced extraction (every
   * identity change the caller makes) from repeating the pdf.js read, and an
   * OCR page with no items simply renders none.
   */
  const textItems = useMemo(
    () => selectTextLayerItems({ page: pageNumber, live: liveItems, extraction }).items,
    [pageNumber, liveItems, extraction],
  );

  /**
   * The selection release is handled by the viewer's scroll box, not each page:
   * a selection that starts here and ends on the next page (or over the gap
   * between pages) still reports, exactly once, from where it started.
   */

  /** The pointer in page points, so the pure hit test needs no DOM. */
  const pointFrom = (event: { clientX: number; clientY: number }): PointerPoint | null => {
    const element = pageRef.current;
    if (element === null) return null;
    const box = element.getBoundingClientRect();
    const ratio = scale > 0 ? scale : 1;
    return { x: (event.clientX - box.left) / ratio, y: (event.clientY - box.top) / ratio };
  };

  const hitIds = (point: PointerPoint): string[] =>
    annotationsAtPoint(painted, point).map((annotation) => annotation.id);

  /**
   * The press is stored in client/CSS pixels, the same space as the click
   * release that `isPlainClick` compares it against; page points only feed the
   * hit test.
   */
  const handlePointerDown = (event: PointerEvent<HTMLDivElement>): void => {
    press.current = event.button === 0 ? pressPointFrom(event) : null;
  };

  const handlePointerMove = (event: PointerEvent<HTMLDivElement>): void => {
    if (painted.length === 0) return;
    const point = pointFrom(event);
    const next = point === null ? null : (hitIds(point)[0] ?? null);
    setHoveredId((previous) => (previous === next ? previous : next));
  };

  /**
   * Highlights are hit-tested here rather than by their paint, so the text
   * layer keeps the pointer and a drag starting on a highlight still selects
   * the words under it. A plain click (no drag, no live text selection) picks
   * the topmost highlight under the point, and a repeated click on an overlap
   * cycles down the stack.
   */
  const handleClick = (event: MouseEvent<HTMLDivElement>): void => {
    const start = press.current;
    press.current = null;
    if (painted.length === 0) return;

    const target = event.target;
    if (
      target instanceof Element &&
      target.closest('button, a, input, textarea, select') !== null
    ) {
      return;
    }
    if (start !== null && !isPlainClick(start, { x: event.clientX, y: event.clientY })) {
      return;
    }
    const native = window.getSelection();
    if (native !== null && !native.isCollapsed) return;

    const point = pointFrom(event);
    if (point === null) return;
    const next = cycleAnnotationHit(hitIds(point), selectedAnnotationId ?? null);
    if (next !== null) onSelectAnnotation?.(next);
  };

  return (
    <div
      ref={pageRef}
      className={hoveredId === null ? 'pdf-page' : 'pdf-page pdf-page--over-highlight'}
      data-page={pageNumber}
      role="region"
      aria-label={`Page ${pageNumber}`}
      style={{ width, height }}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerLeave={() => setHoveredId(null)}
      onClick={handleClick}
    >
      <canvas ref={canvasRef} className="pdf-page__canvas" />

      {textItems.length > 0 ? (
        <div className="pdf-text-layer" data-text-layer="true">
          {textItems.map((item, index) => (
            <span
              // Items are stable per page; index is the only tie-breaker for
              // duplicate strings on one line.
              key={`${item.charStart}-${index}`}
              style={{
                left: item.x * scale,
                top: item.y * scale,
                width: item.w * scale,
                height: item.h * scale,
                fontSize: item.fontSize * scale,
              }}
            >
              {item.str}
            </span>
          ))}
        </div>
      ) : null}

      {/*
        Paint order is stacking order: evidence first, user annotations above
        it, find marks (a later sibling in `PageSlot`) on top. Every layer stays
        pointer-events: none, so reordering does not change any hit target; the
        annotation rects are hit-tested from this page's click handler.
      */}
      <AnchorOverlay rects={rects} scale={scale} pulseKey={pulseKey} />
      <AnnotationLayer
        annotations={painted}
        scale={scale}
        selectedId={selectedAnnotationId}
        hoveredId={hoveredId}
        onSelect={onSelectAnnotation}
      />

      {renderError !== null ? (
        <div className="pdf-page__error" role="alert">
          <p>Page {pageNumber} failed to render.</p>
          <button
            type="button"
            className="btn btn--sm"
            onClick={() => setRetry((current) => current + 1)}
          >
            Retry
          </button>
        </div>
      ) : null}

      {renderError === null && textError !== null ? (
        <span className="pdf-page__note" title={textError}>
          Text layer unavailable
        </span>
      ) : null}
    </div>
  );
}
