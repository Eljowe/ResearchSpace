import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AnchorRect, LayoutItem } from '../../lib/anchor/types';
import {
  buildTextLayerItems,
  renderPageToCanvas,
  type PdfDocument,
} from '../../services/pdf/render';
import type { ExtractionResult } from '../../services/pdf/schema';
import { AnchorOverlay } from './AnchorOverlay';
import { AnnotationLayer, type AnnotationPaint } from './AnnotationLayer';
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
  /** Reports a text selection ending inside this page. */
  onTextSelected?: ((selection: TextSelectionSnapshot) => void) | undefined;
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
  onTextSelected,
  onMeasured,
}: PageCanvasProps) {
  const pageRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [liveItems, setLiveItems] = useState<LayoutItem[]>([]);
  const [renderError, setRenderError] = useState<string | null>(null);
  const [textError, setTextError] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);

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
   * Report a finished selection only when it ends inside this page. A selection
   * spanning two pages still reports its full text; the page number is the
   * resolver's ranking hint, never an acceptance rule.
   */
  const handleSelectionEnd = useCallback(() => {
    if (onTextSelected === undefined) return;
    const element = pageRef.current;
    const selection = window.getSelection();
    if (element === null || selection === null || selection.isCollapsed) return;
    if (selection.rangeCount === 0) return;

    const text = selection.toString().trim();
    if (text.length === 0) return;

    const range = selection.getRangeAt(0);
    if (!element.contains(range.commonAncestorContainer)) return;

    const box = range.getBoundingClientRect();
    onTextSelected({
      text,
      page: pageNumber,
      rect: { left: box.left, top: box.top, width: box.width, height: box.height },
    });
  }, [onTextSelected, pageNumber]);

  return (
    <div
      ref={pageRef}
      className="pdf-page"
      data-page={pageNumber}
      role="region"
      aria-label={`Page ${pageNumber}`}
      style={{ width, height }}
      onMouseUp={handleSelectionEnd}
      onKeyUp={handleSelectionEnd}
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

      <AnnotationLayer
        annotations={annotations ?? []}
        scale={scale}
        selectedId={selectedAnnotationId}
        onSelect={onSelectAnnotation}
      />
      <AnchorOverlay rects={rects} scale={scale} pulseKey={pulseKey} />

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
