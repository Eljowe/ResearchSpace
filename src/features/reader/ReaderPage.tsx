import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { z } from 'zod';
import { ArrowLeftIcon, CheckIcon, QuoteIcon } from '../../components/Icons';
import { repository } from '../../db/memory';
import { sampleArticle, sampleArticleText } from '../../db/seed';
import { buildDocIndex } from '../../lib/anchor/docIndex';
import { resolveQuote } from '../../lib/anchor/resolve';
import type { AnchorMatch } from '../../lib/anchor/types';
import { detectSections, type SectionNode } from '../../lib/text/sections';
import { truncateWords } from '../../lib/text/sentences';
import { buildMockBrief } from '../../services/llm/mock';
import type { Claim } from '../../services/llm/provider';
import { extractPaper } from '../../services/pdf/extract';
import {
  loadPdfJsHandle,
  openDocument,
  PdfRenderError,
  type PdfDocument,
} from '../../services/pdf/render';
import type { ExtractionResult } from '../../services/pdf/schema';
import { PdfToolbar } from './PdfToolbar';
import { PdfViewer, type PdfViewerHandle } from './PdfViewer';
import {
  BRIEF_WIDTH,
  RAIL_WIDTH,
  clampPaneWidth,
  readPaneWidths,
  writePaneWidths,
} from './paneLayout';
import { ReadingStatusChip } from './ReadingStatusChip';
import { autoReadingStatus, isReadingStatus, type ReadingStatus } from './readingStatus';
import { ResizeHandle } from './ResizeHandle';
import { SectionRail } from './SectionRail';
import {
  buildRailSections,
  currentSectionId,
  sectionJumpTarget,
  type RailSection,
} from './sectionRailModel';
import { buildStubDocument } from './stubDoc';

interface Entry {
  claim: Claim;
  number: number;
  resolved: AnchorMatch | null;
}

interface SectionView {
  sectionId: string;
  summary: string;
  entries: Entry[];
}

type PdfState =
  | { status: 'idle' }
  | { status: 'loading'; phase: 'opening' | 'extracting' }
  | {
      status: 'ready';
      doc: PdfDocument;
      fileName: string;
      extraction: ExtractionResult | null;
      extractionError: string | null;
      sections: SectionNode[];
    }
  | { status: 'error'; code: string; message: string };

const STUB = buildStubDocument();
const SENTENCE_BY_KEY = new Map(
  STUB.sentences.map((sentence) => [`${sentence.paragraphId}:${sentence.index}`, sentence]),
);
const STUB_SECTIONS = detectSections({
  items: STUB.index.layout.items,
  docText: sampleArticleText,
  norm: STUB.index.norm,
  segments: STUB.index.segments,
});
const STUB_RAIL = buildRailSections(STUB_SECTIONS);

const pageParamSchema = z.coerce.number().int().positive();

function readReadingStatus(key: string, fallback: ReadingStatus): ReadingStatus {
  try {
    const raw = window.localStorage.getItem(key);
    return isReadingStatus(raw) ? raw : fallback;
  } catch {
    return fallback;
  }
}

function writeReadingStatus(key: string, status: ReadingStatus): void {
  try {
    window.localStorage.setItem(key, status);
  } catch {
    // Reading status still works for this session.
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

/**
 * Reader shell (UX section 5): section rail | brief | document.
 *
 * Without a PDF the page renders the stub article exactly as before - mock
 * claims, click-to-highlight and the grounding detail. Opening a local PDF
 * routes the bytes through `openDocument` + `extractPaper`, fills the rail from
 * `detectSections`, and replaces the stub document with the virtualised viewer.
 */
export default function ReaderPage() {
  const { sourceId } = useParams();
  const [searchParams] = useSearchParams();
  const initialPage = useMemo(() => {
    const parsed = pageParamSchema.safeParse(searchParams.get('page'));
    return parsed.success ? parsed.data : undefined;
  }, [searchParams]);

  const [pdfState, setPdfState] = useState<PdfState>({ status: 'idle' });
  const [pdfEpoch, setPdfEpoch] = useState(0);
  const [pdfPage, setPdfPage] = useState(1);
  const viewerRef = useRef<PdfViewerHandle>(null);
  const stubScrollRef = useRef<HTMLDivElement>(null);

  const [paneWidths, setPaneWidths] = useState(readPaneWidths);
  const [briefOpen, setBriefOpen] = useState(false);

  const statusKey = `researchSpace.reader.status.${sourceId ?? 'stub'}`;
  const [readingStatus, setReadingStatus] = useState<ReadingStatus>(() =>
    readReadingStatus(statusKey, sourceId === undefined ? 'read' : 'unread'),
  );
  const readingStatusRef = useRef(readingStatus);

  useEffect(() => {
    readingStatusRef.current = readingStatus;
    writeReadingStatus(statusKey, readingStatus);
  }, [readingStatus, statusKey]);

  useEffect(() => {
    const next = readReadingStatus(statusKey, sourceId === undefined ? 'read' : 'unread');
    setReadingStatus(next);
    readingStatusRef.current = next;
  }, [sourceId, statusKey]);

  /* ------------------------------------------------------------ stub brief */

  const stubBriefSections = useMemo<SectionView[]>(() => {
    const brief = buildMockBrief({
      sourceId: sampleArticle.sourceId,
      title: sampleArticle.title,
      text: sampleArticleText,
    });

    let number = 0;
    return brief.sections.map((section) => ({
      sectionId: section.sectionId,
      summary: section.summary,
      entries: section.claims.map((claim) => {
        number += 1;
        const quote = claim.quotes[0];
        const options = quote?.page === undefined ? undefined : { pageHint: quote.page };
        return {
          claim,
          number,
          resolved: resolveQuote(STUB.index, quote?.text ?? claim.text, options),
        };
      }),
    }));
  }, []);

  const entries = useMemo(
    () => stubBriefSections.flatMap((section) => section.entries),
    [stubBriefSections],
  );
  const [activeId, setActiveId] = useState<string | null>(() => entries[0]?.claim.id ?? null);
  const activeEntry = entries.find((entry) => entry.claim.id === activeId) ?? null;
  const annotations = useMemo(() => repository.listAnnotations(sampleArticle.sourceId), []);
  const grounded = entries.filter((entry) => entry.resolved !== null).length;

  useEffect(() => {
    if (pdfState.status !== 'idle') return;
    const target = document.querySelector<HTMLElement>('[data-claim-highlight="true"]');
    target?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }, [activeId, pdfState.status]);

  const activeResolved = activeEntry?.resolved ?? null;
  const activeQuote = activeEntry?.claim.quotes[0];

  const activeLocation = useMemo(() => {
    if (activeResolved === null) return null;
    for (const sentence of STUB.sentences) {
      if (activeResolved.charStart < sentence.end && activeResolved.charEnd > sentence.start) {
        return { paragraph: sentence.paragraphNumber, section: sentence.paragraphId };
      }
    }
    return null;
  }, [activeResolved]);

  /* ---------------------------------------------------------- PDF loading */

  const handleOpenFile = useCallback(
    async (file: File) => {
      setPdfState({ status: 'loading', phase: 'opening' });
      try {
        const bytes = new Uint8Array(await file.arrayBuffer());
        // pdf.js may transfer the buffer to its worker while opening; keep a
        // copy for the extraction pass that follows.
        const extractionBytes = bytes.slice();
        const doc = await openDocument(bytes);

        setPdfState({ status: 'loading', phase: 'extracting' });

        let extraction: ExtractionResult | null = null;
        let extractionError: string | null = null;
        let sections: SectionNode[] = [];

        try {
          const pdfjs = await loadPdfJsHandle();
          extraction = await extractPaper(extractionBytes, { pdfjs });
          const index = buildDocIndex({
            docText: extraction.docText,
            layout: extraction.layout,
          });
          sections = detectSections({
            items: extraction.layout.items,
            docText: extraction.docText,
            norm: index.norm,
            segments: index.segments,
          });
        } catch (error) {
          extractionError = messageOf(error);
        }

        setPdfState({
          status: 'ready',
          doc,
          fileName: file.name,
          extraction,
          extractionError,
          sections,
        });
        setPdfEpoch((epoch) => epoch + 1);
        setPdfPage(1);
        setReadingStatus('unread');
        readingStatusRef.current = 'unread';
        writeReadingStatus(statusKey, 'unread');
      } catch (error) {
        setPdfState({
          status: 'error',
          code: error instanceof PdfRenderError ? error.code : 'E_PDF_LOAD',
          message: messageOf(error),
        });
      }
    },
    [statusKey],
  );

  const activeDoc = pdfState.status === 'ready' ? pdfState.doc : null;
  useEffect(() => {
    if (activeDoc === null) return undefined;
    return () => {
      void activeDoc.destroy();
    };
  }, [activeDoc]);

  const pageSizes = useMemo(() => {
    if (pdfState.status !== 'ready' || pdfState.extraction === null) return undefined;
    return pdfState.extraction.layout.pages.map((page) => ({
      width: page.width,
      height: page.height,
    }));
  }, [pdfState]);

  const statusText = useMemo(() => {
    if (pdfState.status === 'idle') return 'Stub document · no PDF loaded';
    if (pdfState.status === 'loading') {
      return pdfState.phase === 'opening' ? 'Opening PDF…' : 'Extracting text…';
    }
    if (pdfState.status === 'error') return `PDF error · ${pdfState.code}`;

    const pages = pdfState.extraction?.layout.pageCount ?? pdfState.doc.numPages;
    if (pdfState.extraction === null) {
      return `${pages} pages · text extraction failed`;
    }
    const items = pdfState.extraction.layout.items.length;
    return `${pages} pages · ${items} items · ${pdfState.sections.length} sections detected`;
  }, [pdfState]);

  /* -------------------------------------------------------- reading status */

  const progressRef = useRef({ openedAt: Date.now(), viewed: new Set<number>(), lastPageSince: 0 });

  useEffect(() => {
    if (activeDoc === null) return;
    progressRef.current = {
      openedAt: Date.now(),
      viewed: new Set<number>([1]),
      lastPageSince: activeDoc.numPages === 1 ? Date.now() : 0,
    };
    setPdfPage(1);
  }, [activeDoc]);

  const handlePdfPageChange = useCallback(
    (page: number) => {
      setPdfPage(page);
      const progress = progressRef.current;
      progress.viewed.add(page);

      const pageCount =
        pdfState.status === 'ready'
          ? (pdfState.extraction?.layout.pageCount ?? pdfState.doc.numPages)
          : 1;

      if (page >= pageCount) {
        if (progress.lastPageSince === 0) progress.lastPageSince = Date.now();
      } else {
        progress.lastPageSince = 0;
      }
    },
    [pdfState],
  );

  useEffect(() => {
    if (pdfState.status !== 'ready') return undefined;
    const pageCount = pdfState.extraction?.layout.pageCount ?? pdfState.doc.numPages;

    const timer = window.setInterval(() => {
      const progress = progressRef.current;
      const next = autoReadingStatus(readingStatusRef.current, {
        elapsedMs: Date.now() - progress.openedAt,
        pagesViewed: progress.viewed.size,
        pageCount,
        lastPageDwellMs: progress.lastPageSince === 0 ? 0 : Date.now() - progress.lastPageSince,
      });
      if (next !== readingStatusRef.current) {
        readingStatusRef.current = next;
        setReadingStatus(next);
      }
    }, 1000);

    return () => window.clearInterval(timer);
  }, [pdfState]);

  const handleManualStatus = useCallback((next: ReadingStatus) => {
    readingStatusRef.current = next;
    setReadingStatus(next);
  }, []);

  /* --------------------------------------------------------- section rail */

  const railSections = useMemo(
    () => (pdfState.status === 'ready' ? buildRailSections(pdfState.sections) : STUB_RAIL),
    [pdfState],
  );

  const [stubSectionId, setStubSectionId] = useState<string | null>(STUB_RAIL[0]?.id ?? null);

  const stubSectionStarts = useMemo(() => {
    const starts = new Map<string, number>();
    for (const section of STUB_RAIL) {
      const sentence =
        STUB.sentences.find(
          (candidate) => section.charStart >= candidate.start && section.charStart < candidate.end,
        ) ?? STUB.sentences.find((candidate) => candidate.start >= section.charStart);
      if (sentence !== undefined) starts.set(section.id, sentence.start);
    }
    return starts;
  }, []);

  const activeSectionId =
    pdfState.status === 'ready' ? currentSectionId(railSections, pdfPage) : stubSectionId;

  const handleSectionSelect = useCallback(
    (section: RailSection) => {
      if (pdfState.status === 'ready') {
        const items = pdfState.extraction?.layout.items ?? [];
        const pageHeights = pdfState.extraction?.layout.pages.map((page) => page.height) ?? [];
        viewerRef.current?.scrollToLocation(sectionJumpTarget(section, items, pageHeights));
        return;
      }

      const scroll = stubScrollRef.current;
      const start = stubSectionStarts.get(section.id);
      setStubSectionId(section.id);
      if (scroll === null || start === undefined) return;

      const target = scroll.querySelector<HTMLElement>(`[data-stub-start="${start}"]`);
      target?.scrollIntoView({
        block: 'center',
        behavior: prefersReducedMotion() ? 'auto' : 'smooth',
      });
    },
    [pdfState, stubSectionStarts],
  );

  const handleStubScroll = (): void => {
    const scroll = stubScrollRef.current;
    if (scroll === null) return;

    const threshold = scroll.getBoundingClientRect().top + 32;
    let current = STUB_RAIL[0]?.id ?? null;

    for (const section of STUB_RAIL) {
      const start = stubSectionStarts.get(section.id);
      if (start === undefined) continue;
      const element = scroll.querySelector<HTMLElement>(`[data-stub-start="${start}"]`);
      if (element !== null && element.getBoundingClientRect().top <= threshold) {
        current = section.id;
      }
    }

    setStubSectionId((previous) => (previous === current ? previous : current));
  };

  /* ----------------------------------------------------------- pane widths */

  const handleRailChange = useCallback((value: number) => {
    setPaneWidths((previous) => ({
      ...previous,
      rail: clampPaneWidth(value, RAIL_WIDTH.min, RAIL_WIDTH.max),
    }));
  }, []);

  const handleRailCommit = useCallback((value: number) => {
    setPaneWidths((previous) => {
      const next = {
        ...previous,
        rail: clampPaneWidth(value, RAIL_WIDTH.min, RAIL_WIDTH.max),
      };
      writePaneWidths(next);
      return next;
    });
  }, []);

  const handleBriefChange = useCallback((value: number) => {
    setPaneWidths((previous) => ({
      ...previous,
      brief: clampPaneWidth(value, BRIEF_WIDTH.min, BRIEF_WIDTH.max),
    }));
  }, []);

  const handleBriefCommit = useCallback((value: number) => {
    setPaneWidths((previous) => {
      const next = {
        ...previous,
        brief: clampPaneWidth(value, BRIEF_WIDTH.min, BRIEF_WIDTH.max),
      };
      writePaneWidths(next);
      return next;
    });
  }, []);

  /* -------------------------------------------------------------- keyboard */

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return;

      const target = event.target;
      if (
        target instanceof HTMLElement &&
        (target.isContentEditable ||
          target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT')
      ) {
        return;
      }

      if (event.key === 'Escape' && briefOpen) {
        event.preventDefault();
        setBriefOpen(false);
        return;
      }

      if (pdfState.status === 'ready') return;

      if (event.key === 'j' || event.key === 'k') {
        if (entries.length === 0) return;
        event.preventDefault();
        setActiveId((previous) => {
          const index = entries.findIndex((entry) => entry.claim.id === previous);
          const offset = event.key === 'j' ? 1 : -1;
          const nextIndex = (index + offset + entries.length) % entries.length;
          return entries[nextIndex]?.claim.id ?? previous;
        });
        return;
      }

      if (event.key === 'Enter' && activeId !== null) {
        event.preventDefault();
        const highlighted = document.querySelector<HTMLElement>('[data-claim-highlight="true"]');
        highlighted?.scrollIntoView({
          block: 'center',
          behavior: prefersReducedMotion() ? 'auto' : 'smooth',
        });
        return;
      }

      if (event.key === 'Escape') {
        const claim =
          activeId === null
            ? null
            : document.querySelector<HTMLElement>(`[data-claim-id="${activeId}"]`);
        claim?.focus();
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeId, briefOpen, entries, pdfState.status]);

  const handleDocumentKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const scroll = stubScrollRef.current;
    if (scroll === null) return;

    const step = 80;
    if (event.key === 'ArrowDown') scroll.scrollBy({ top: step, behavior: 'auto' });
    else if (event.key === 'ArrowUp') scroll.scrollBy({ top: -step, behavior: 'auto' });
    else if (event.key === 'ArrowLeft') scroll.scrollBy({ left: -step, behavior: 'auto' });
    else if (event.key === 'ArrowRight') scroll.scrollBy({ left: step, behavior: 'auto' });
    else return;

    event.preventDefault();
  };

  /* --------------------------------------------------------------- render */

  const readerStyle = {
    '--reader-rail-width': `${paneWidths.rail}px`,
    '--reader-brief-width': `${paneWidths.brief}px`,
  } as CSSProperties;

  const title = pdfState.status === 'ready' ? pdfState.fileName : sampleArticle.title;

  return (
    <div className={briefOpen ? 'reader reader--brief-open' : 'reader'}>
      <div className="reader__toolbar">
        <Link className="btn btn--ghost btn--sm" to="/">
          <ArrowLeftIcon size={14} />
          Library
        </Link>
        <span className="toolbar__sep" aria-hidden="true" />
        <span className="truncate reader__title" title={title}>
          {title}
        </span>
        <span className="toolbar__spacer" />
        <button
          type="button"
          className="btn btn--ghost btn--sm reader-toolbar__brief-toggle"
          aria-expanded={briefOpen}
          aria-controls="reader-brief"
          onClick={() => setBriefOpen((open) => !open)}
        >
          Brief
        </button>
      </div>

      <div className="reader__body" style={readerStyle}>
        <SectionRail
          sections={railSections}
          currentId={activeSectionId}
          pageCount={
            pdfState.status === 'ready'
              ? (pdfState.extraction?.layout.pageCount ?? pdfState.doc.numPages)
              : STUB.index.layout.pageCount
          }
          annotationCount={annotations.length}
          readingStatus={readingStatus}
          onSelect={handleSectionSelect}
        />

        <ResizeHandle
          className="resize-handle--rail"
          value={paneWidths.rail}
          min={RAIL_WIDTH.min}
          max={RAIL_WIDTH.max}
          label="Resize section rail"
          onChange={handleRailChange}
          onCommit={handleRailCommit}
        />

        <section id="reader-brief" className="brief reader-brief" aria-label="Brief">
          {pdfState.status === 'idle' ? (
            <>
              <div className="brief__head">
                <div className="brief__head-row">
                  <span className="eyebrow">Brief</span>
                  <span className="brief__count">
                    {entries.length} claims · {grounded} grounded
                  </span>
                </div>
                <p className="tldr">
                  Mock brief. Every claim carries a verbatim quote from the document, so it can be
                  anchored and highlighted without a model.
                </p>
              </div>

              <div className="brief__scroll">
                {stubBriefSections.map((section) => (
                  <div className="brief-section" key={section.sectionId}>
                    <h2 className="brief-section__title">{section.sectionId}</h2>
                    <p className="brief-section__summary">{section.summary}</p>
                    {section.entries.map((entry) => {
                      const isActive = entry.claim.id === activeId;
                      return (
                        <button
                          key={entry.claim.id}
                          type="button"
                          className={isActive ? 'claim claim--active' : 'claim'}
                          aria-pressed={isActive}
                          data-claim-id={entry.claim.id}
                          onClick={() => setActiveId(entry.claim.id)}
                        >
                          <span className="claim__marker">[{entry.number}]</span>
                          <span className="claim__body">
                            <span className="claim__text">{entry.claim.text}</span>
                            <span className="claim__meta">
                              <span className={`kind kind--${entry.claim.kind}`}>
                                {entry.claim.kind}
                              </span>
                              {entry.resolved !== null ? (
                                <span className="grounded">
                                  <CheckIcon size={10} /> grounded
                                </span>
                              ) : (
                                <span className="grounded grounded--none">unanchored</span>
                              )}
                            </span>
                          </span>
                        </button>
                      );
                    })}
                  </div>
                ))}

                <div className="brief__grounding">
                  <div className="brief__head-row">
                    <span className="eyebrow">Grounding</span>
                    <span className="brief__count mono">
                      {grounded}/{entries.length}
                    </span>
                  </div>
                  <p className="grounding__hint">
                    Select a claim to highlight the sentence it was extracted from.
                  </p>

                  {activeEntry === null ? (
                    <div className="empty">
                      <QuoteIcon size={20} />
                      No claim selected.
                    </div>
                  ) : (
                    <>
                      <div className="grounding__label">
                        Claim [{activeEntry.number}] · {activeEntry.claim.kind}
                      </div>
                      {activeResolved === null ? (
                        <p className="grounding__hint">
                          This claim’s quote could not be located in the document text.
                        </p>
                      ) : (
                        <>
                          <blockquote className="grounding__quote">
                            {activeQuote?.text ?? activeEntry.claim.text}
                          </blockquote>
                          <div className="grounding__meta">
                            <span className={`meta-pill meta-pill--${activeResolved.method}`}>
                              {activeResolved.method}
                            </span>
                            <span className="meta-pill">
                              {Math.round(activeResolved.confidence * 100)}% confident
                            </span>
                            <span className="meta-pill">p. {activeResolved.page}</span>
                          </div>
                          <p className="grounding__hint" style={{ marginTop: 10 }}>
                            {activeLocation === null
                              ? 'Resolved in normalized text.'
                              : `Highlighted in paragraph ${activeLocation.paragraph} of the stub page.`}{' '}
                            <span
                              className="mono"
                              style={{ fontSize: 10, color: 'var(--muted-2)' }}
                            >
                              chars {activeResolved.charStart}–{activeResolved.charEnd}
                            </span>
                          </p>
                          <p className="grounding__hint" style={{ marginTop: 8, fontSize: 11 }}>
                            The highlight is produced by resolving the quote against the document,
                            not by a hard-coded mapping.
                          </p>
                        </>
                      )}
                    </>
                  )}

                  <div className="grounding__section">
                    <div className="grounding__label">Annotations ({annotations.length})</div>
                    {annotations.map((annotation) => (
                      <div className="annotation" key={annotation.id}>
                        <p className="annotation__quote">
                          “{truncateWords(annotation.anchor.quote, 18)}”
                        </p>
                        <p className="annotation__comment">{annotation.comment}</p>
                        <p className="annotation__meta">
                          p. {annotation.anchor.page} · {annotation.anchor.method} ·{' '}
                          {Math.round(annotation.anchor.confidence * 100)}%
                        </p>
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            </>
          ) : (
            <>
              <div className="brief__head">
                <div className="brief__head-row">
                  <span className="eyebrow">Brief</span>
                  <ReadingStatusChip status={readingStatus} onChange={handleManualStatus} />
                </div>
                <p className="tldr">
                  {pdfState.status === 'ready'
                    ? 'No brief yet. Extraction is complete; brief generation lands with M2-08.'
                    : 'Preparing the document for reading.'}
                </p>
              </div>

              <div className="brief__scroll">
                {pdfState.status === 'loading' ? (
                  <div className="reader-pane-state" role="status">
                    <p>{pdfState.phase === 'opening' ? 'Opening PDF…' : 'Extracting text…'}</p>
                    <p className="field__hint">
                      Text extraction walks every page and can take a moment for large files.
                    </p>
                  </div>
                ) : null}

                {pdfState.status === 'error' ? (
                  <div className="reader-pane-state reader-pane-state--error" role="alert">
                    <p className="reader-pane-state__code mono">{pdfState.code}</p>
                    <p>{pdfState.message}</p>
                    <p className="field__hint">
                      Use <strong>Open PDF</strong> in the document toolbar to choose another file.
                    </p>
                  </div>
                ) : null}

                {pdfState.status === 'ready' ? (
                  <>
                    <div className="extract-stats">
                      <div className="extract-stat">
                        <span className="extract-stat__value mono">
                          {pdfState.extraction?.layout.pageCount ?? pdfState.doc.numPages}
                        </span>
                        <span className="extract-stat__label">pages</span>
                      </div>
                      <div className="extract-stat">
                        <span className="extract-stat__value mono">
                          {pdfState.extraction?.layout.items.length ?? '—'}
                        </span>
                        <span className="extract-stat__label">text items</span>
                      </div>
                      <div className="extract-stat">
                        <span className="extract-stat__value mono">{pdfState.sections.length}</span>
                        <span className="extract-stat__label">sections</span>
                      </div>
                    </div>

                    {pdfState.extractionError !== null ? (
                      <p className="reader-pane-state--error field__hint">
                        Text extraction failed: {pdfState.extractionError}
                      </p>
                    ) : null}

                    <div className="reader-empty-brief">
                      <h2 className="reader-empty-brief__title">No brief yet</h2>
                      <p className="grounding__hint">
                        The PDF is rendered and its text extracted. Brief generation arrives with
                        task M2-08; until then the document pane is the whole reading surface.
                      </p>
                      <button
                        type="button"
                        className="btn btn--primary"
                        disabled
                        title="Brief generation arrives with task M2-08"
                      >
                        Generate brief
                      </button>
                      <p className="field__hint">
                        Disabled: the brief pipeline (M2-08) is not implemented yet.
                      </p>
                    </div>
                  </>
                ) : null}
              </div>
            </>
          )}
        </section>

        <ResizeHandle
          className="resize-handle--brief"
          value={paneWidths.brief}
          min={BRIEF_WIDTH.min}
          max={BRIEF_WIDTH.max}
          label="Resize brief"
          onChange={handleBriefChange}
          onCommit={handleBriefCommit}
        />

        <section className="reader-doc" aria-label="Document">
          {pdfState.status === 'ready' ? (
            <PdfViewer
              key={`pdf-${pdfEpoch}`}
              ref={viewerRef}
              doc={pdfState.doc}
              pageSizes={pageSizes}
              initialPage={initialPage}
              memoryKey={`researchSpace.reader.scroll.${sourceId ?? pdfState.fileName}`}
              status={statusText}
              onOpenFile={handleOpenFile}
              onPageChange={handlePdfPageChange}
            />
          ) : (
            <>
              <PdfToolbar
                page={1}
                pageCount={1}
                scale={1}
                disabled
                status={statusText}
                onOpenFile={handleOpenFile}
              />
              <div
                className="doc reader-doc__scroll"
                ref={stubScrollRef}
                tabIndex={0}
                aria-label="Stub document text"
                onScroll={handleStubScroll}
                onKeyDown={handleDocumentKeyDown}
              >
                <article className="doc__page">
                  <p className="doc__kicker">Stub page · mock extraction</p>
                  <h1 className="doc__title">{sampleArticle.title}</h1>
                  <p className="doc__byline">{sampleArticle.authors.join(' · ')}</p>
                  <p className="doc__venue">
                    {sampleArticle.venue} · {sampleArticle.year}
                  </p>
                  <div className="doc__rule" />

                  {sampleArticle.paragraphs.map((paragraph) => (
                    <p className="doc__p" key={paragraph.id}>
                      {paragraph.sentences.map((sentence, index) => {
                        const range = SENTENCE_BY_KEY.get(`${paragraph.id}:${index}`);
                        const isActive =
                          activeResolved !== null &&
                          range !== undefined &&
                          activeResolved.charStart < range.end &&
                          activeResolved.charEnd > range.start;
                        return (
                          <span
                            key={`${paragraph.id}-${index}`}
                            className={
                              isActive ? 'doc__sentence doc__sentence--active' : 'doc__sentence'
                            }
                            data-claim-highlight={isActive ? 'true' : undefined}
                            data-stub-start={range?.start}
                            title={isActive ? 'Highlighted by the active claim' : undefined}
                          >
                            {sentence}
                            {index < paragraph.sentences.length - 1 ? ' ' : ''}
                          </span>
                        );
                      })}
                    </p>
                  ))}

                  <div className="doc__pagefoot">1</div>
                </article>
              </div>
            </>
          )}
        </section>
      </div>
    </div>
  );
}
