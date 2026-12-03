import {
  forwardRef,
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import type { AnchorMatch, AnchorRect } from '../../lib/anchor/types';
import {
  clampScale,
  decodeScrollMemory,
  encodeScrollMemory,
  fitPageScale,
  fitWidthScale,
  pageAtScrollTop,
  pageTopOffsets,
  rectToViewport,
  settledScrollTop,
  topForPage,
  visiblePageRange,
  type ReaderScrollMemory,
} from '../../lib/readerViewport';
import type { PdfDocument } from '../../services/pdf/render';
import type { ExtractionResult } from '../../services/pdf/schema';
import type { AnnotationPaint } from './AnnotationLayer';
import { PageCanvas, type PageSize, type TextSelectionSnapshot } from './PageCanvas';
import { PdfToolbar, type PdfFindBarProps } from './PdfToolbar';

const PAGE_GAP = 12;
const PAGE_MARGIN_Y = 16;
/** Total horizontal chrome subtracted from the scroll viewport for fit width. */
const PAGE_H_PADDING = 48;
const ZOOM_STEP = 0.1;
/** Matches painted per render; the current match is always included. */
const FIND_PAINT_CAP = 50;
/** Shared empty arrays so a page with no rects, paints or marks keeps one identity. */
const NO_RECTS: readonly AnchorRect[] = [];
const NO_PAINTS: readonly AnnotationPaint[] = [];
const NO_MARKS: readonly PageFindMarks[] = [];

/** One find match's page rectangles; `current` paints the stronger treatment. */
export interface FindHighlight {
  rects: readonly AnchorRect[];
  current: boolean;
}

interface PageFindMarks {
  rects: AnchorRect[];
  current: boolean;
}

export interface PdfViewerProps {
  doc: PdfDocument;
  /** Page sizes in PDF points, indexed from page 1. Extraction supplies these. */
  pageSizes?: readonly PageSize[];
  /** The document's extraction; OCR pages read their text layer from it. */
  extraction?: ExtractionResult | null;
  /** Rects to highlight; a claim anchor only needs its rectangles here. */
  anchor?: Pick<AnchorMatch, 'rects'> | null;
  /** Persisted annotations, grouped per page by this viewer. */
  annotations?: readonly AnnotationPaint[] | undefined;
  /** The annotation the rail inspector is editing. */
  selectedAnnotationId?: string | null | undefined;
  /** Selects a highlight clicked on a page, as the rail row does. */
  onSelectAnnotation?: ((id: string) => void) | undefined;
  /** Reports a finished text selection inside a page. */
  onTextSelected?: ((selection: TextSelectionSnapshot) => void) | undefined;
  /**
   * Reports a user-initiated scroll (wheel, scrollbar drag, arrow keys). A
   * programmatic jump never calls it, so callers can invalidate a saved offset
   * without dropping it on their own scroll.
   */
  onUserScroll?: (() => void) | undefined;
  /** In-document find controls rendered by the toolbar. */
  find?: PdfFindBarProps | undefined;
  /** Current find matches as page rectangles, painted by the viewer. */
  findHighlights?: readonly FindHighlight[] | undefined;
  /** Increments to replay the highlight pulse on the target rects. */
  pulseKey?: number | undefined;
  /** Deep-link page (`?page=4`); wins over scroll memory. */
  initialPage?: number;
  /** localStorage key for scroll memory, e.g. `reader.scroll.<sourceId>`. */
  memoryKey?: string;
  status?: string;
  onOpenFile?: (file: File) => void;
  onPageChange?: (page: number) => void;
}

/** Scroll geometry a claim jump needs, in the scroll container's coordinates. */
export interface JumpMetrics {
  /** Page top inside the scroll content, in CSS pixels (already scaled). */
  pageTop: number;
  /** Current zoom: CSS pixels per PDF point. */
  scale: number;
  /** Height of the scroll viewport in CSS pixels. */
  viewportHeight: number;
}

export interface PdfViewerHandle {
  scrollToLocation(target: { page: number; yFraction?: number }): void;
  fitWidth(): void;
  fitPage(): void;
  /** Scale the current viewport would use for Fit width; 0 before layout. */
  getFitWidthScale(): number;
  /** Current scroll offset, in CSS pixels. */
  getScrollTop(): number;
  /** Scroll to an absolute offset, easing unless the user asked for reduced motion. */
  setScrollTop(top: number): void;
  /** Geometry `jumpScrollTarget` needs for one page. */
  getJumpMetrics(page: number): JumpMetrics;
  /** Put keyboard focus back on the document (used when Find closes). */
  focusDocument(): void;
}

interface PendingInitial {
  page: number;
  scrollTop: number;
  scale: number;
}

function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  if (sorted.length % 2 === 1) return sorted[middle] ?? 0;
  return ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2;
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

function readMemory(key: string): ReaderScrollMemory | null {
  try {
    return decodeScrollMemory(window.localStorage.getItem(key));
  } catch {
    return null;
  }
}

function writeMemory(key: string, memory: ReaderScrollMemory): void {
  try {
    window.localStorage.setItem(key, encodeScrollMemory(memory));
  } catch {
    // Persistence is optional; scrolling still works.
  }
}

/**
 * Find rectangles for one page. Like `AnchorOverlay`, it converts page points
 * to CSS pixels with the shared `rectToViewport`; the ink is decorative, so the
 * layer is hidden from assistive tech.
 */
function FindMarks({
  marks,
  scale,
}: {
  marks: readonly PageFindMarks[];
  scale: number;
}): ReactNode {
  if (marks.length === 0) return null;

  return (
    <div className="pdf-find-layer" aria-hidden="true">
      {marks.flatMap((mark, markIndex) =>
        mark.rects.map((rect, rectIndex) => {
          const box = rectToViewport(rect, { scale, pageOriginY: 0 });
          return (
            <span
              key={`${markIndex}-${rectIndex}`}
              className={mark.current ? 'pdf-find-mark pdf-find-mark--current' : 'pdf-find-mark'}
              style={{ left: box.left, top: box.top, width: box.width, height: box.height }}
            />
          );
        }),
      )}
    </div>
  );
}

/**
 * One page slot in the scroll content, memoised. A scroll event that does not
 * move the mounted window re-renders the viewer, but every slot's props keep
 * their identity, so no slot (and no page canvas) re-renders with it.
 */
interface PageSlotProps {
  pageNumber: number;
  /** CSS top of the slot inside the scroll content. */
  top: number;
  width: number;
  height: number;
  mounted: boolean;
  doc: PdfDocument;
  extraction: ExtractionResult | null;
  scale: number;
  rects: readonly AnchorRect[];
  annotations: readonly AnnotationPaint[];
  marks: readonly PageFindMarks[];
  selectedAnnotationId: string | null | undefined;
  pulseKey: number | undefined;
  onSelectAnnotation: ((id: string) => void) | undefined;
  onMeasured: (pageNumber: number, dims: PageSize) => void;
}

const PageSlot = memo(function PageSlot({
  pageNumber,
  top,
  width,
  height,
  mounted,
  doc,
  extraction,
  scale,
  rects,
  annotations,
  marks,
  selectedAnnotationId,
  pulseKey,
  onSelectAnnotation,
  onMeasured,
}: PageSlotProps) {
  return (
    <div className="pdf-page-slot" data-page-slot={pageNumber} style={{ top, width, height }}>
      {mounted ? (
        <>
          <PageCanvas
            doc={doc}
            pageNumber={pageNumber}
            extraction={extraction}
            scale={scale}
            width={width}
            height={height}
            rects={rects}
            annotations={annotations}
            selectedAnnotationId={selectedAnnotationId}
            onSelectAnnotation={onSelectAnnotation}
            pulseKey={pulseKey}
            onMeasured={onMeasured}
          />
          <FindMarks marks={marks} scale={scale} />
        </>
      ) : (
        <span className="pdf-page-slot__placeholder" aria-hidden="true">
          {pageNumber}
        </span>
      )}
    </div>
  );
});

/**
 * Windowed continuous PDF view.
 *
 * Every page keeps a stable slot in the scroll content, but only the visible
 * window plus one page on each side mounts a `PageCanvas`. Heights come from
 * the extraction layout; pages rendered before their size is known report it
 * back into a cache. Scroll offsets, page indicator and zoom memory are
 * recalculated from the same pure viewport functions used by the unit tests.
 */
export const PdfViewer = forwardRef<PdfViewerHandle, PdfViewerProps>(function PdfViewer(
  {
    doc,
    pageSizes,
    extraction,
    anchor,
    annotations,
    selectedAnnotationId,
    onSelectAnnotation,
    onTextSelected,
    onUserScroll,
    find,
    findHighlights,
    pulseKey,
    initialPage,
    memoryKey,
    status,
    onOpenFile,
    onPageChange,
  },
  ref,
) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [scale, setScale] = useState(1);
  const scaleRef = useRef(1);
  const [scrollTop, updateScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(0);
  const [measuredSizes, setMeasuredSizes] = useState<Record<number, PageSize>>({});

  const pointSizes = useMemo(() => {
    return Array.from({ length: doc.numPages }, (_, index) => {
      return pageSizes?.[index] ?? measuredSizes[index + 1] ?? null;
    });
  }, [doc.numPages, pageSizes, measuredSizes]);

  const fallbackSize = useMemo<PageSize>(() => {
    const known = pointSizes.filter((size): size is PageSize => size !== null);
    if (known.length === 0) return { width: 612, height: 792 };
    return {
      width: median(known.map((size) => size.width)),
      height: median(known.map((size) => size.height)),
    };
  }, [pointSizes]);

  const maxPageWidthPt = useMemo(() => {
    let widest = fallbackSize.width;
    for (const size of pointSizes) {
      if (size !== null && size.width > widest) widest = size.width;
    }
    return widest;
  }, [fallbackSize.width, pointSizes]);

  const maxPageHeightPt = useMemo(() => {
    let tallest = fallbackSize.height;
    for (const size of pointSizes) {
      if (size !== null && size.height > tallest) tallest = size.height;
    }
    return tallest;
  }, [fallbackSize.height, pointSizes]);

  const widths = useMemo(
    () => pointSizes.map((size) => (size === null ? fallbackSize.width : size.width) * scale),
    [fallbackSize.width, pointSizes, scale],
  );

  const heights = useMemo(
    () => pointSizes.map((size) => (size === null ? fallbackSize.height : size.height) * scale),
    [fallbackSize.height, pointSizes, scale],
  );

  const pageTops = useMemo(
    () => pageTopOffsets(heights, PAGE_GAP).map((top) => top + PAGE_MARGIN_Y),
    [heights],
  );

  const contentHeight = useMemo(() => {
    if (heights.length === 0) return 2 * PAGE_MARGIN_Y;
    const lastHeight = heights[heights.length - 1] ?? 0;
    const lastTop = pageTops[pageTops.length - 1] ?? 0;
    return lastTop + lastHeight + PAGE_MARGIN_Y;
  }, [heights, pageTops]);

  const pageWindow = useMemo(
    () =>
      visiblePageRange({
        scrollTop,
        viewportHeight,
        pageTops,
        pageHeights: heights,
        overscan: 1,
      }),
    [heights, pageTops, scrollTop, viewportHeight],
  );

  const currentPage = useMemo(
    () => Math.min(doc.numPages, Math.max(1, pageAtScrollTop(scrollTop, pageTops))),
    [doc.numPages, pageTops, scrollTop],
  );

  const pageTopsRef = useRef(pageTops);
  const heightsRef = useRef(heights);
  useEffect(() => {
    pageTopsRef.current = pageTops;
    heightsRef.current = heights;
  }, [heights, pageTops]);

  const scrollTopRef = useRef(0);
  const viewportHeightRef = useRef(0);

  /**
   * Stores the offset the page window and indicator are derived from. An offset
   * that leaves both unchanged keeps the previous value, so React bails out
   * instead of re-rendering every page slot for each scroll event. `force` is
   * for programmatic jumps, which must land even inside the mounted window.
   */
  const settleScrollTop = useCallback((next: number, force = false): void => {
    const offset = Math.max(0, Number.isFinite(next) ? next : 0);
    const settled = force
      ? offset
      : settledScrollTop({
          previous: scrollTopRef.current,
          next: offset,
          viewportHeight: viewportHeightRef.current,
          pageTops: pageTopsRef.current,
          pageHeights: heightsRef.current,
          overscan: 1,
        });
    scrollTopRef.current = settled;
    updateScrollTop(settled);
  }, []);

  const initialised = useRef(false);
  const pendingInitial = useRef<PendingInitial | null>(null);
  const memoryTimer = useRef<number | undefined>(undefined);

  const setScaleSafe = useCallback((next: number) => {
    const clamped = clampScale(next);
    scaleRef.current = clamped;
    setScale(clamped);
  }, []);

  const saveMemory = useCallback(() => {
    if (memoryKey === undefined) return;
    const element = scrollRef.current;
    if (element === null) return;
    writeMemory(memoryKey, {
      page: pageAtScrollTop(element.scrollTop, pageTopsRef.current),
      scale: scaleRef.current,
      scrollTop: element.scrollTop,
    });
  }, [memoryKey]);

  const scheduleMemorySave = useCallback(() => {
    if (memoryKey === undefined) return;
    if (memoryTimer.current !== undefined) window.clearTimeout(memoryTimer.current);
    memoryTimer.current = window.setTimeout(() => {
      memoryTimer.current = undefined;
      saveMemory();
    }, 250);
  }, [memoryKey, saveMemory]);

  const fitWidth = useCallback(() => {
    const element = scrollRef.current;
    if (element === null) return;
    setScaleSafe(fitWidthScale(maxPageWidthPt, element.clientWidth, PAGE_H_PADDING));
    scheduleMemorySave();
  }, [maxPageWidthPt, scheduleMemorySave, setScaleSafe]);

  const fitPage = useCallback(() => {
    const element = scrollRef.current;
    if (element === null) return;
    setScaleSafe(
      fitPageScale(
        maxPageWidthPt,
        maxPageHeightPt,
        element.clientWidth,
        element.clientHeight,
        PAGE_H_PADDING,
      ),
    );
    scheduleMemorySave();
  }, [maxPageHeightPt, maxPageWidthPt, scheduleMemorySave, setScaleSafe]);

  /** Current Fit width for this viewport; 0 until the scroll box has a width. */
  const getFitWidthScale = useCallback((): number => {
    const element = scrollRef.current;
    if (element === null || element.clientWidth === 0) return 0;
    return fitWidthScale(maxPageWidthPt, element.clientWidth, PAGE_H_PADDING);
  }, [maxPageWidthPt]);

  const changeScale = useCallback(
    (next: number) => {
      setScaleSafe(next);
      scheduleMemorySave();
    },
    [scheduleMemorySave, setScaleSafe],
  );

  const scrollToLocation = useCallback(
    (target: { page: number; yFraction?: number }) => {
      const element = scrollRef.current;
      if (element === null) return;

      const page = Math.min(doc.numPages, Math.max(1, Math.floor(target.page)));
      const pageTop = topForPage(page, pageTopsRef.current);
      const pageHeight = heightsRef.current[page - 1] ?? 0;
      const fraction =
        target.yFraction === undefined ? 0 : Math.min(1, Math.max(0, target.yFraction));
      const top = Math.max(0, pageTop + fraction * pageHeight - 8);

      element.scrollTo({ top, behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
    },
    [doc.numPages],
  );

  const getScrollTop = useCallback((): number => {
    return scrollRef.current?.scrollTop ?? 0;
  }, []);

  const scrollToOffset = useCallback(
    (top: number) => {
      const element = scrollRef.current;
      if (element === null) return;

      const next = Math.max(0, Number.isFinite(top) ? top : 0);
      element.scrollTo({ top: next, behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
      settleScrollTop(next, true);
      scheduleMemorySave();
    },
    [scheduleMemorySave, settleScrollTop],
  );

  const getJumpMetrics = useCallback((page: number): JumpMetrics => {
    const element = scrollRef.current;
    const pageNumber = Number.isFinite(page) ? Math.max(1, Math.floor(page)) : 1;
    return {
      pageTop: topForPage(pageNumber, pageTopsRef.current),
      scale: scaleRef.current,
      viewportHeight: element?.clientHeight ?? 0,
    };
  }, []);

  const focusDocument = useCallback((): void => {
    scrollRef.current?.focus();
  }, []);

  useImperativeHandle(
    ref,
    () => ({
      scrollToLocation,
      fitWidth,
      fitPage,
      getFitWidthScale,
      getScrollTop,
      setScrollTop: scrollToOffset,
      getJumpMetrics,
      focusDocument,
    }),
    [
      fitPage,
      fitWidth,
      focusDocument,
      getFitWidthScale,
      getJumpMetrics,
      getScrollTop,
      scrollToLocation,
      scrollToOffset,
    ],
  );

  const handleMeasured = useCallback((pageNumber: number, dims: PageSize) => {
    const activeScale = scaleRef.current > 0 ? scaleRef.current : 1;
    setMeasuredSizes((current) => {
      if (current[pageNumber] !== undefined) return current;
      return {
        ...current,
        [pageNumber]: { width: dims.width / activeScale, height: dims.height / activeScale },
      };
    });
  }, []);

  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (element === null) return undefined;

    const measure = (): void => {
      viewportHeightRef.current = element.clientHeight;
      setViewportHeight(element.clientHeight);
    };
    measure();

    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  // Zoom and resize move the pages under a fixed offset, and a shrinking
  // content height lets the browser clamp it: re-read the DOM whenever the
  // geometry changes so the mounted window and indicator follow the page the
  // reader can actually see.
  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (element === null) return;
    settleScrollTop(element.scrollTop, true);
  }, [pageTops, settleScrollTop, viewportHeight]);

  useEffect(() => {
    if (initialised.current) return;
    const element = scrollRef.current;
    if (element === null || element.clientWidth === 0) return;

    initialised.current = true;
    const memory = memoryKey === undefined ? null : readMemory(memoryKey);
    const fitted = fitWidthScale(maxPageWidthPt, element.clientWidth, PAGE_H_PADDING);

    if (initialPage !== undefined) {
      const targetScale = clampScale(memory?.scale ?? fitted);
      setScaleSafe(targetScale);
      pendingInitial.current = { page: initialPage, scrollTop: 0, scale: targetScale };
    } else if (memory !== null) {
      setScaleSafe(memory.scale);
      pendingInitial.current = {
        page: memory.page,
        scrollTop: memory.scrollTop,
        scale: memory.scale,
      };
    } else {
      setScaleSafe(fitted);
    }
  }, [doc, initialPage, maxPageWidthPt, memoryKey, setScaleSafe]);

  useEffect(() => {
    const pending = pendingInitial.current;
    if (pending === null) return;
    if (Math.abs(scale - pending.scale) > 0.001) return;

    const element = scrollRef.current;
    if (element === null) return;

    pendingInitial.current = null;
    element.scrollTop = Math.max(pending.scrollTop, topForPage(pending.page, pageTops));
    settleScrollTop(element.scrollTop, true);
  }, [pageTops, scale, settleScrollTop]);

  useEffect(() => {
    onPageChange?.(currentPage);
  }, [currentPage, onPageChange]);

  useEffect(() => {
    return () => {
      if (memoryTimer.current !== undefined) {
        window.clearTimeout(memoryTimer.current);
        memoryTimer.current = undefined;
      }
      saveMemory();
    };
  }, [saveMemory]);

  const handleScroll = (): void => {
    const element = scrollRef.current;
    if (element === null) return;
    settleScrollTop(element.scrollTop);
    scheduleMemorySave();
  };

  /**
   * Report a finished text selection, once, from the page it started on.
   *
   * Listening on the scroll box rather than each page means a drag that ends
   * over the gap between pages, the scrollbar or a page that unmounted still
   * reports. The start page is the resolver's ranking hint, never an acceptance
   * rule: an anchor that spans pages carries the full quote and all rectangles.
   */
  const handleSelectionEnd = useCallback(() => {
    if (onTextSelected === undefined) return;
    const selection = window.getSelection();
    if (selection === null || selection.isCollapsed || selection.rangeCount === 0) return;

    const text = selection.toString().trim();
    if (text.length === 0) return;

    const range = selection.getRangeAt(0);
    const start = range.startContainer;
    const startElement = start instanceof Element ? start : (start.parentElement ?? null);
    const pageElement = startElement?.closest<HTMLElement>('.pdf-page[data-page]') ?? null;
    if (pageElement === null) return;

    const page = Number(pageElement.dataset.page);
    if (!Number.isFinite(page)) return;

    const box = range.getBoundingClientRect();
    if (box.width === 0 && box.height === 0) return;

    onTextSelected({
      text,
      page,
      rect: { left: box.left, top: box.top, width: box.width, height: box.height },
    });
  }, [onTextSelected]);

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.ctrlKey || event.metaKey || event.altKey) return;

    const element = scrollRef.current;
    if (element === null) return;

    const step = 80;
    let dx = 0;
    let dy = 0;

    if (event.key === 'ArrowDown') dy = step;
    else if (event.key === 'ArrowUp') dy = -step;
    else if (event.key === 'ArrowLeft') dx = -step;
    else if (event.key === 'ArrowRight') dx = step;
    else if (event.key === '0') {
      event.preventDefault();
      fitPage();
      return;
    } else {
      return;
    }

    event.preventDefault();
    element.scrollBy({ top: dy, left: dx, behavior: 'auto' });
    onUserScroll?.();
  };

  const rectsByPage = useMemo(() => {
    const map = new Map<number, AnchorRect[]>();
    for (const rect of anchor?.rects ?? []) {
      if (rect.page < 1 || rect.page > doc.numPages) continue;
      const list = map.get(rect.page) ?? [];
      list.push(rect);
      map.set(rect.page, list);
    }
    return map;
  }, [anchor, doc.numPages]);

  /**
   * Split each annotation's rects onto their pages so a page only receives its
   * own highlights. Multi-line and multi-page annotations stay one record; only
   * the painted slices are per page.
   */
  const annotationPaintsByPage = useMemo(() => {
    const map = new Map<number, AnnotationPaint[]>();
    for (const annotation of annotations ?? []) {
      const byPage = new Map<number, AnchorRect[]>();
      for (const rect of annotation.rects) {
        if (rect.page < 1 || rect.page > doc.numPages) continue;
        const list = byPage.get(rect.page) ?? [];
        list.push(rect);
        byPage.set(rect.page, list);
      }
      for (const [page, rects] of byPage) {
        const list = map.get(page) ?? [];
        list.push({
          id: annotation.id,
          color: annotation.color,
          rects,
          quote: annotation.quote,
        });
        map.set(page, list);
      }
    }
    return map;
  }, [annotations, doc.numPages]);

  /**
   * Find matches split onto their pages and capped for painting: the current
   * match is always kept, and other matches only while one of their pages is in
   * the mounted window. The whole set is capped so a one-letter query cannot
   * paint thousands of spans.
   */
  const findPaintsByPage = useMemo(() => {
    const map = new Map<number, PageFindMarks[]>();
    if (findHighlights === undefined || findHighlights.length === 0) return map;

    const firstPage = pageWindow.first;
    const lastPage = pageWindow.last;
    let painted = 0;

    for (const highlight of findHighlights) {
      if (painted >= FIND_PAINT_CAP) break;

      const byPage = new Map<number, AnchorRect[]>();
      for (const rect of highlight.rects) {
        if (rect.page < 1 || rect.page > doc.numPages) continue;
        const list = byPage.get(rect.page) ?? [];
        list.push(rect);
        byPage.set(rect.page, list);
      }
      if (byPage.size === 0) continue;

      const visible =
        highlight.current ||
        [...byPage.keys()].some((page) => page >= firstPage && page <= lastPage);
      if (!visible) continue;

      for (const [page, rects] of byPage) {
        if (!highlight.current && (page < firstPage || page > lastPage)) continue;
        const list = map.get(page) ?? [];
        list.push({ rects, current: highlight.current });
        map.set(page, list);
      }
      painted += 1;
    }

    return map;
  }, [doc.numPages, findHighlights, pageWindow.first, pageWindow.last]);

  return (
    <div className="pdf-viewer">
      <PdfToolbar
        page={currentPage}
        pageCount={doc.numPages}
        scale={scale}
        status={status}
        find={find}
        onOpenFile={onOpenFile}
        onFitWidth={fitWidth}
        onFitPage={fitPage}
        onZoomIn={() => changeScale(scale + ZOOM_STEP)}
        onZoomOut={() => changeScale(scale - ZOOM_STEP)}
      />

      <div
        ref={scrollRef}
        className="pdf-scroll"
        tabIndex={0}
        role="document"
        aria-label="PDF document"
        onScroll={handleScroll}
        onMouseUp={handleSelectionEnd}
        onKeyUp={handleSelectionEnd}
        onWheel={() => onUserScroll?.()}
        onPointerDown={(event) => {
          // A scrollbar drag targets the scroll box itself; a press on a page
          // is a selection or a highlight click, which clears the highlight
          // through its own path.
          if (event.target === event.currentTarget) onUserScroll?.();
        }}
        onKeyDown={handleKeyDown}
      >
        <div className="pdf-pages" style={{ height: contentHeight }}>
          {Array.from({ length: doc.numPages }, (_, index) => {
            const pageNumber = index + 1;
            const mounted = pageNumber >= pageWindow.first && pageNumber <= pageWindow.last;

            return (
              <PageSlot
                key={pageNumber}
                pageNumber={pageNumber}
                top={pageTops[index] ?? 0}
                width={widths[index] ?? 0}
                height={heights[index] ?? 0}
                mounted={mounted}
                doc={doc}
                extraction={extraction ?? null}
                scale={scale}
                rects={rectsByPage.get(pageNumber) ?? NO_RECTS}
                annotations={annotationPaintsByPage.get(pageNumber) ?? NO_PAINTS}
                marks={findPaintsByPage.get(pageNumber) ?? NO_MARKS}
                selectedAnnotationId={selectedAnnotationId}
                pulseKey={pulseKey}
                onSelectAnnotation={onSelectAnnotation}
                onMeasured={handleMeasured}
              />
            );
          })}
        </div>
      </div>
    </div>
  );
});
