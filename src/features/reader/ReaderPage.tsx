import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
} from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { z } from 'zod';
import { ArrowLeftIcon, CheckIcon, QuoteIcon } from '../../components/Icons';
import { namedDocumentTitle, useDocumentTitle } from '../../app/documentTitle';
import { requestSearchFocus } from '../../app/searchFocus';
import { sampleArticle, sampleArticleText } from '../../db/seed';
import { buildDocIndex } from '../../lib/anchor/docIndex';
import { normalizeNoteRefLocator, type NoteRefSource } from '../../lib/anchor/noteRef';
import { anchorFromSelection } from '../../lib/anchor/fromSelection';
import { rectsForRange } from '../../lib/anchor/rects';
import { resolveQuote } from '../../lib/anchor/resolve';
import type { AnchorMatch, DocIndex } from '../../lib/anchor/types';
import { anchorsForClaim } from '../../lib/brief/coverage';
import { selectStoredBriefForRestore } from '../../lib/brief/restore';
import type { BriefValidationError } from '../../lib/brief/validate';
import { READER_BREAKPOINTS, shellModeFor } from '../../lib/layout/breakpoints';
import { detectSections, isBackMatterSection, type SectionNode } from '../../lib/text/sections';
import { truncateWords } from '../../lib/text/sentences';
import {
  briefContentHash,
  briefPaperFingerprint,
  briefPromptSectionFor,
  budgetRefusalFor,
  buildPromptSections,
  generateGroundedBrief,
  promptAbstractFor,
  regenerateBriefSection,
  type BriefGenerationMode,
  type BriefGenerationPhase,
  type BriefPipelineError,
  type GroundedBriefReady,
} from '../../services/brief/generate';
import { createBriefStore } from '../../services/brief/persistence';
import { buildMockBrief, createMockProvider } from '../../services/llm/mock';
import type { Claim, LlmProvider } from '../../services/llm/provider';
import { CURRENT_PROMPT_VERSIONS, type BriefPromptSection } from '../../services/llm/prompts';
import {
  resolveBriefProvider,
  resolvedModel,
  type BriefProviderResolution,
} from '../../services/llm/selection';
import type { BriefUsage } from '../../services/llm/brief';
import { getLocalServiceStatus } from '../../services/localRuntime';
import { backlinksForSource, getNoteRef, savePassageRef } from '../../services/noteRefs';
import { createNote, getNote, listNotes, updateNote } from '../../services/notes';
import { indexSourceBody } from '../../services/search';
import {
  createAnnotation,
  deleteAnnotation,
  listAnnotations,
  updateAnnotation,
} from '../../services/annotations';
import type {
  AnnotationColor,
  AnnotationRecord,
  BacklinkRowRecord,
  NoteRefRecord,
} from '../../services/contracts';
import { extractPaper, PdfExtractionError, type PdfJsHandle } from '../../services/pdf/extract';
import {
  MIN_CHARS_PER_PAGE,
  densityFromCounts,
  isLikelyScanned,
} from '../../services/pdf/diagnostics';
import { loadExtraction } from '../../services/pdf/extractionCache';
import { createPdfJsExtractor } from '../../services/pdf/extractor';
import { pickThinPages } from '../../services/ocr/extractOcr';
import { isTauriRuntime } from '../../services/ipc';
import {
  getKey,
  getLlmSettings,
  saveLlmSettings,
  subscribeLlmSettings,
} from '../../services/settings';
import {
  getSourceOverview,
  readSourcePdf,
  setReadingStatus as setSourceReadingStatus,
  setSourceLastRead,
  type SourceOverview,
} from '../../services/sources';
import {
  loadPdfJsHandle,
  openDocument,
  PdfRenderError,
  type PdfDocument,
} from '../../services/pdf/render';
import { releasePdfDocument } from '../../services/pdf/lifecycle';
import type { ExtractionResult } from '../../services/pdf/schema';
import { PdfOpenFileButton, PdfToolbar, type PdfFindBarProps } from './PdfToolbar';
import { PdfViewer, type FindHighlight, type PdfViewerHandle } from './PdfViewer';
import type { TextSelectionSnapshot } from './PageCanvas';
import { ReaderErrorNote } from './ReaderErrorNote';
import { readerErrorView, readerNotice, type ReaderErrorView } from './readerError';
import {
  BriefPane,
  type BriefPaneState,
  type BriefProviderInfo,
  type BriefProviderIssue,
  type BriefRegenerateFailure,
} from './BriefPane';
import { AnnotationInspector } from './AnnotationInspector';
import { planAnnotationReanchor } from './annotationReanchor';
import { applyAnnotationReanchor } from './annotationReanchorApply';
import {
  annotationAccessibleLabel,
  annotationColorSpec,
  annotationCountsBySection,
  annotationsForSource,
  compareAnnotations,
  isOrphanedAnnotation,
  undoWindow,
} from './annotationModel';
import { SelectionToolbar, type CiteNoteChoice, type CiteSaved } from './SelectionToolbar';
import { appendCiteMarker, citeNoteBody, citeNoteTitle, recentCiteNotes } from './citeModel';
import { refSourceForPaper } from './readerNotesModel';
import { providerLabelForId } from './briefAckModel';
import { generateDisabledReason, providerChipLabel, briefPromptTitle } from './briefPaneModel';
import { briefPaperDetailsChanged } from './briefView';
import { findInText, nextIndex } from './findModel';
import { announcementFor, jumpScrollTarget } from './jumpTarget';
import {
  BRIEF_WIDTH,
  NOTES_WIDTH,
  PANE_HANDLE_WIDTH,
  RAIL_WIDTH,
  auxiliaryPanesInline,
  clampPaneWidth,
  documentMinWidth,
  fitAuxiliaryPanes,
  fitPaneWidths,
  readPaneState,
  readerBudget,
  writePaneState,
  type AuxiliaryPane,
  type AuxiliaryPaneFit,
} from './paneLayout';
import { ReadingStatusChip } from './ReadingStatusChip';
import {
  canRecognise,
  OCR_CANCEL_LABEL,
  ocrActionLabel,
  ocrAnnouncement,
  ocrNote,
  ocrPercent,
  ocrReanchorNotice,
  SCANNED_TEXT_HINT,
  shouldShowScannedBanner,
  type OcrReanchorNotice,
} from './ocrModel';
import { useOcrRun } from './useOcrRun';
import ReaderSelect from './ReaderSelect';
import { autoReadingStatus, type ReadingStatus } from './readingStatus';
import { ResizeHandle } from './ResizeHandle';
import { SectionRail } from './SectionRail';
import {
  annotationsHeightRange,
  clampAnnotationsHeight,
  readRailSplit,
  writeRailSplit,
} from './railSplit';
import {
  clampGroundingHeight,
  groundingHeightRange,
  readBriefSplit,
  writeBriefSplit,
} from './briefSplit';
import { useBriefHeadSplit } from './useBriefHeadSplit';
import { ReaderNotesPanel } from './ReaderNotesPanel';
import { ShortcutSheet } from './ShortcutSheet';
import { claimStep, isInteractiveTarget, shouldIgnoreShortcut } from './shortcuts';
import {
  readerDocumentView,
  shouldReadStoredPdf,
  storedPdfFailureText,
} from './readerDocumentModel';
import { useProjects } from '../projects/projectStore';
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
      /** Null when extraction failed; brief generation needs it to anchor. */
      docIndex: DocIndex | null;
      /** Top-level, non-reference sections offered to the brief prompt. */
      briefSections: BriefPromptSection[];
    }
  | { status: 'error'; code: string; message: string };

type BriefState =
  | { status: 'empty' }
  /** The click resolved the provider and key; generation has not started. */
  | { status: 'loading' }
  | { status: 'generating'; phase: BriefGenerationPhase }
  | {
      status: 'ready';
      result: GroundedBriefReady;
      /**
       * Set when the restored brief is the source's newest but does not match
       * the current text or prompt family. It stays readable; section
       * regeneration is disabled so an old record is never mixed with current
       * output.
       */
      outdated?: boolean;
    }
  | {
      status: 'failed';
      error: BriefPipelineError;
      model?: string;
      usage?: BriefUsage;
      attempts?: number;
      /** Validation issues behind the failure; shown as up to three lines. */
      issues?: BriefValidationError[];
      /** App-authored next step, e.g. where a missing key is added. */
      hint?: string;
    };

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
const STUB_GENERATE_REASON = generateDisabledReason({
  hasPdf: false,
  hasExtraction: false,
  sectionCount: 0,
});

/** One annotation's sentence-level paint in the stub article. */
interface StubAnnotationMark {
  color: AnnotationColor;
  fill: string;
  outline: string;
  label: string;
  selected: boolean;
}

/** Copy for a locally picked file, which has no library row to write against. */
const DETACHED_TITLE = 'This PDF is not in your library.';
const DETACHED_NOTICE = 'Annotations and briefs are disabled until you import it.';
const DETACHED_ANNOTATION_REASON =
  'Annotations are disabled because this PDF is not in your library. Import it first.';

const pageParamSchema = z.coerce.number().int().positive();

/**
 * How long a jump pulse keeps its spans in the DOM. The CSS animation is
 * 1200 ms; removing the nodes afterwards is what makes the pulse transient
 * even when `prefers-reduced-motion` turns the animation off.
 */
const PULSE_MS = 1200;

/** The notes margin starts closed; the toggle remembers the choice. */
const NOTES_OPEN_KEY = 'researchSpace.reader.notesOpen';

function readNotesOpen(): boolean {
  try {
    return window.localStorage.getItem(NOTES_OPEN_KEY) === 'true';
  } catch {
    return false;
  }
}

function writeNotesOpen(open: boolean): void {
  try {
    window.localStorage.setItem(NOTES_OPEN_KEY, open ? 'true' : 'false');
  } catch {
    // The panel still toggles for this session.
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
function ReaderArticle() {
  const { sourceId } = useParams();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const focusRefId = searchParams.get('focus');
  const refParam = searchParams.get('ref');
  const initialPage = useMemo(() => {
    const parsed = pageParamSchema.safeParse(searchParams.get('page'));
    return parsed.success ? parsed.data : undefined;
  }, [searchParams]);

  const projects = useProjects();
  const projectId = projects.activeId ?? undefined;
  const [notesOpen, setNotesOpen] = useState(readNotesOpen);
  const [viewportWidth, setViewportWidth] = useState(() => window.innerWidth);
  /** Which auxiliary pane the user opened last; it wins a narrow viewport. */
  const lastAuxPaneOpened = useRef<AuxiliaryPane | null>(null);

  useEffect(() => {
    writeNotesOpen(notesOpen);
  }, [notesOpen]);

  const [pdfState, setPdfState] = useState<PdfState>({ status: 'idle' });
  /**
   * True when the open document is a local file the user picked, not the
   * stored PDF of the routed paper. Writes keyed by the routed source are
   * blocked while it is set, so a local file cannot annotate another paper.
   */
  const [detached, setDetached] = useState(false);
  const [pdfEpoch, setPdfEpoch] = useState(0);
  /** Invalidates an in-flight open when the route moves to another paper. */
  const pdfLoadRunRef = useRef(0);
  /** The source id whose stored file was already requested; one attempt each. */
  const attemptedSourcePdfRef = useRef<string | null>(null);
  /** The latest document request; a manual pick outranks a pending stored read. */
  const documentRequestRef = useRef(0);
  const [pdfPage, setPdfPage] = useState(1);
  const viewerRef = useRef<PdfViewerHandle>(null);
  /** The open PDF's bytes, kept so "Recognise text" never re-reads the file. */
  const pdfBytesRef = useRef<Uint8Array | null>(null);
  /** The pdf.js handle loaded for extraction; OCR renders pages through it. */
  const pdfJsRef = useRef<PdfJsHandle | null>(null);
  const stubScrollRef = useRef<HTMLDivElement>(null);
  /** The brief column, so a failed document can hand focus back to it. */
  const briefPaneRef = useRef<HTMLElement>(null);

  /* --------------------------------------------------- note refs and backlinks */

  const [backlinkRows, setBacklinkRows] = useState<BacklinkRowRecord[]>([]);
  const [backlinkToken, setBacklinkToken] = useState(0);
  /** Set when the backlink read fails, so the rail can offer a retry. */
  const [backlinksFailed, setBacklinksFailed] = useState(false);
  const [focusRef, setFocusRef] = useState<NoteRefRecord | null>(null);
  const [focusLoading, setFocusLoading] = useState(false);
  const [noteRefError, setNoteRefError] = useState<string | null>(null);
  /** Set once the anchored focus jump has run for one ref id. */
  const focusJumpDoneRef = useRef<string | null>(null);
  /** Stub-mode equivalent of the anchored rects: the sentences to pulse. */
  const [stubFocus, setStubFocus] = useState<{ start: number; end: number } | null>(null);

  /* ------------------------------------------------------- evidence highlight */

  /**
   * The claim whose quote is highlighted. Null means no evidence highlight is
   * up; it is only ever set by an explicit claim activation (click, `j`/`k`),
   * never on load or after generation (UX section 7).
   */
  const [activeClaimId, setActiveClaimId] = useState<string | null>(null);
  /** Bumped on a jump so the pulse spans remount and animate once. */
  const [pulseKey, setPulseKey] = useState(0);
  /** Scroll offset and claim to return to when the highlight is dismissed. */
  const savedJumpRef = useRef<{ scrollTop: number; claimId: string } | null>(null);
  /** Whether the "Back to brief" control is showing; the ref above holds the data. */
  const [jumpReturnVisible, setJumpReturnVisible] = useState(false);
  const [announcement, setAnnouncement] = useState('');

  /**
   * Dismisses an open `?focus=` passage. The route param is the source of the
   * highlight, so it is removed with `replace`: the jump-to-passage entry stays
   * in history, and the same link works again from the note.
   */
  const dismissFocusHighlight = useCallback(() => {
    setStubFocus(null);
    setFocusRef(null);
    if (!searchParams.has('focus')) return;
    const next = new URLSearchParams(searchParams);
    next.delete('focus');
    setSearchParams(next, { replace: true });
  }, [searchParams, setSearchParams]);

  /**
   * Clears whichever evidence highlight is up (active claim and/or cited
   * passage). `restoreScroll` returns to the offset saved before a claim jump,
   * and is only passed when that saved jump is still valid.
   */
  const clearEvidenceHighlight = useCallback(
    (options?: { restoreScroll?: boolean }) => {
      const saved = savedJumpRef.current;
      savedJumpRef.current = null;
      setJumpReturnVisible(false);
      setActiveClaimId(null);
      setPulseKey(0);
      dismissFocusHighlight();
      if (options?.restoreScroll === true && saved !== null) {
        viewerRef.current?.setScrollTop(saved.scrollTop);
        document.querySelector<HTMLElement>(`[data-claim-id="${saved.claimId}"]`)?.focus();
        setAnnouncement('Returned to your previous reading position.');
      }
    },
    [dismissFocusHighlight],
  );

  /** A manual scroll or pane change invalidates the saved return offset. */
  const dropSavedJump = useCallback(() => {
    savedJumpRef.current = null;
    setJumpReturnVisible(false);
  }, []);

  // The pulse is a moment, not a state: drop its spans once the animation has
  // run, so nothing is left visible under reduced motion (base.css).
  useEffect(() => {
    if (pulseKey === 0) return undefined;
    const timer = window.setTimeout(() => setPulseKey(0), PULSE_MS);
    return () => window.clearTimeout(timer);
  }, [pulseKey]);

  // The rail line is source-side: how many notes cite this paper.
  useEffect(() => {
    if (sourceId === undefined) {
      setBacklinkRows([]);
      setBacklinksFailed(false);
      return undefined;
    }

    let cancelled = false;
    setBacklinksFailed(false);
    backlinksForSource(sourceId)
      .then((rows) => {
        if (!cancelled) setBacklinkRows(rows);
      })
      .catch(() => {
        if (cancelled) return;
        setBacklinkRows([]);
        setBacklinksFailed(true);
      });

    return () => {
      cancelled = true;
    };
  }, [backlinkToken, sourceId]);

  const handleBacklinksChanged = useCallback(() => {
    setBacklinkToken((token) => token + 1);
  }, []);

  const retryBacklinks = useCallback(() => {
    setBacklinkToken((token) => token + 1);
  }, []);

  // `?ref=` is a note reference id: resolve it and open the note that owns it.
  // There is no auto-jump because a pending passage has no rectangles yet.
  useEffect(() => {
    if (refParam === null) return undefined;

    let cancelled = false;
    getNoteRef(refParam)
      .then((ref) => {
        if (!cancelled) {
          navigate(`/notes?note=${encodeURIComponent(ref.noteId)}`, { replace: true });
        }
      })
      .catch(() => {
        if (!cancelled) setNoteRefError(`No note reference with id ${refParam}.`);
      });

    return () => {
      cancelled = true;
    };
  }, [navigate, refParam]);

  // `?focus=` opens one cited passage. The ref carries its resolved anchor, so
  // the reader can jump to it; only a ref with `anchor === null` is pending.
  useEffect(() => {
    focusJumpDoneRef.current = null;
    setStubFocus(null);

    if (focusRefId === null) {
      setFocusRef(null);
      setFocusLoading(false);
      return undefined;
    }

    let cancelled = false;
    setFocusLoading(true);
    setFocusRef(null);
    getNoteRef(focusRefId)
      .then((ref) => {
        if (cancelled) return;
        setFocusRef(ref);
        setFocusLoading(false);
      })
      .catch(() => {
        if (cancelled) return;
        setFocusRef(null);
        setFocusLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [focusRefId]);

  /* -------------------------------------------------------- annotations */

  const effectiveSourceId = sourceId ?? sampleArticle.sourceId;
  // The reader labels the paper from the live library. In the desktop shell the
  // seeded demo rows do not exist, so `getSourceOverview` is the only honest
  // lookup: without a matching row the notes margin must not fall back to the
  // sample paper's cite key.
  const [sourceOverview, setSourceOverview] = useState<SourceOverview | null>(null);
  const [sourceLookup, setSourceLookup] = useState<
    'idle' | 'loading' | 'ready' | 'missing' | 'failed'
  >('idle');

  useEffect(() => {
    let cancelled = false;
    setSourceLookup('loading');

    getSourceOverview(effectiveSourceId)
      .then((source) => {
        if (cancelled) return;
        setSourceOverview(source);
        setSourceLookup(source === null ? 'missing' : 'ready');
      })
      .catch(() => {
        if (cancelled) return;
        setSourceOverview(null);
        setSourceLookup('failed');
      });

    return () => {
      cancelled = true;
    };
  }, [effectiveSourceId]);

  const clickedRefSource = useMemo<NoteRefSource | null>(
    () => refSourceForPaper(sourceOverview, effectiveSourceId),
    [effectiveSourceId, sourceOverview],
  );

  /** `/reader` and the sample id keep the offline demo; every other id is real. */
  const routedSource = sourceId !== undefined;
  const isSampleSource = sourceId === undefined || sourceId === sampleArticle.sourceId;
  const documentView = readerDocumentView({
    routed: routedSource,
    sample: isSampleSource,
    lookup: sourceLookup,
    pdfStatus: pdfState.status,
  });

  /** The source id whose open was already recorded for this visit. */
  const lastReadRecordedRef = useRef<string | null>(null);

  // Stamp the library's last-read time once the real paper's PDF is up. The
  // stub and a detached local file have no library row, and a failed write must
  // never disturb reading, so its error is swallowed.
  useEffect(() => {
    if (documentView === 'stub' || detached || pdfState.status !== 'ready') return;
    if (lastReadRecordedRef.current === effectiveSourceId) return;
    lastReadRecordedRef.current = effectiveSourceId;
    void setSourceLastRead(effectiveSourceId).catch(() => {});
  }, [documentView, detached, effectiveSourceId, pdfState.status]);

  /**
   * The stub brief's summary/claims split. The real pane owns its own through
   * `BriefPane`; both call this hook, so the two boundaries cannot drift.
   */
  const stubHeadSplit = useBriefHeadSplit(briefPaneRef, documentView === 'stub', 120);

  /**
   * The window names the open paper once the library answers. The overview can
   * trail one route behind, so only a matching id counts, and a locally picked
   * file is named by its own file rather than the paper still in the URL. Until
   * one of those is known the route's "Reader" label stands.
   */
  const paperTitle =
    sourceOverview !== null && sourceOverview.id === effectiveSourceId
      ? sourceOverview.title
      : null;
  /**
   * The open paper's stored abstract, from the same library row as the title.
   * When it is null the prompt falls back to the paper's detected Abstract
   * section, so the restore check and the generation call must hash the same
   * fallback. Null when the route has no row (or the lookup failed), which is
   * honest: there is then no stored abstract to hash or send.
   */
  const paperAbstract =
    sourceOverview !== null && sourceOverview.id === effectiveSourceId
      ? sourceOverview.abstract
      : null;
  /**
   * The authors and year the brief prompt interpolates, from the same matching
   * library row as the title. A missing row leaves them undefined, which the
   * prompt renders as `Unknown`.
   */
  const paperAuthors =
    sourceOverview !== null && sourceOverview.id === effectiveSourceId
      ? sourceOverview.authors
      : undefined;
  const paperYear =
    sourceOverview !== null && sourceOverview.id === effectiveSourceId
      ? (sourceOverview.year ?? undefined)
      : undefined;
  /**
   * The fingerprint of the paper details in the library right now. sha256 is
   * async, so it is computed off-render and kept here; the ready brief is then
   * compared with it in render, which is what lets metadata arriving after the
   * PDF opened flag the stored brief without reloading the document. Null
   * before the library answers, so no notice can flash.
   */
  const [paperFingerprint, setPaperFingerprint] = useState<string | null>(null);
  useEffect(() => {
    if (paperTitle === null) {
      setPaperFingerprint(null);
      return undefined;
    }

    let cancelled = false;
    briefPaperFingerprint({ title: paperTitle, authors: paperAuthors, year: paperYear }).then(
      (fingerprint) => {
        if (!cancelled) setPaperFingerprint(fingerprint);
      },
      () => {
        if (!cancelled) setPaperFingerprint(null);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [paperAuthors, paperTitle, paperYear]);

  const pdfFileName = pdfState.status === 'ready' ? pdfState.fileName : null;
  const documentTitle = useMemo(
    () => namedDocumentTitle(detached ? [pdfFileName] : [paperTitle, pdfFileName], 'Reader'),
    [detached, paperTitle, pdfFileName],
  );
  useDocumentTitle(documentTitle);

  /* ------------------------------------------------------------ find */

  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState('');
  /** The query matching runs on; trails `findQuery` by the debounce. */
  const [findDebouncedQuery, setFindDebouncedQuery] = useState('');
  const [findActiveIndex, setFindActiveIndex] = useState(-1);

  // Typing is cheap to keep; matching a long paper is not, so wait for a pause.
  useEffect(() => {
    if (findQuery === findDebouncedQuery) return undefined;
    const timer = window.setTimeout(() => setFindDebouncedQuery(findQuery), 150);
    return () => window.clearTimeout(timer);
  }, [findDebouncedQuery, findQuery]);

  /** The text find runs over: extracted PDF text, or the offline stub article. */
  const findText = useMemo(() => {
    if (pdfState.status === 'ready') return pdfState.extraction?.docText ?? '';
    return documentView === 'stub' ? sampleArticleText : '';
  }, [documentView, pdfState]);

  const findMatches = useMemo(
    () => (findOpen ? findInText(findText, findDebouncedQuery) : []),
    [findDebouncedQuery, findOpen, findText],
  );

  // A new result set (new query or document) starts at the first match.
  useEffect(() => {
    setFindActiveIndex(findMatches.length > 0 ? 0 : -1);
  }, [findMatches]);

  const openFind = useCallback(() => {
    setFindOpen(true);
  }, []);

  const closeFind = useCallback(() => {
    setFindOpen(false);
    setFindQuery('');
    setFindDebouncedQuery('');
    setFindActiveIndex(-1);
    // Put the caret back on the document; the bar unmounts on this render, so
    // wait one frame for the toolbar to settle.
    window.requestAnimationFrame(() => {
      if (pdfState.status === 'ready') viewerRef.current?.focusDocument();
      else stubScrollRef.current?.focus();
    });
  }, [pdfState.status]);

  const handleFindQueryChange = useCallback((query: string) => {
    setFindQuery(query);
  }, []);

  const handleFindNext = useCallback(() => {
    setFindActiveIndex((current) => nextIndex(current, findMatches.length, 'next'));
  }, [findMatches.length]);

  const handleFindPrevious = useCallback(() => {
    setFindActiveIndex((current) => nextIndex(current, findMatches.length, 'previous'));
  }, [findMatches.length]);

  /** Centre the current match: a PDF rect through the viewer, or a stub sentence. */
  useEffect(() => {
    if (!findOpen || findActiveIndex < 0) return;
    const match = findMatches[findActiveIndex];
    if (match === undefined) return;

    if (pdfState.status === 'ready') {
      const layout = pdfState.extraction?.layout;
      if (layout === undefined) return;
      const rects = rectsForRange(layout, match.start, match.end);
      const rect = rects[0];
      const viewer = viewerRef.current;
      if (rect === undefined || viewer === null) return;

      const metrics = viewer.getJumpMetrics(rect.page);
      viewer.setScrollTop(
        jumpScrollTarget({
          rectTopOnPage: rect.y,
          pageTop: metrics.pageTop,
          scale: metrics.scale,
          viewportHeight: metrics.viewportHeight,
        }),
      );
      return;
    }

    if (documentView !== 'stub') return;
    const sentence = STUB.sentences.find(
      (candidate) => match.start < candidate.end && match.end > candidate.start,
    );
    if (sentence === undefined) return;
    window.requestAnimationFrame(() => {
      stubScrollRef.current
        ?.querySelector<HTMLElement>(`[data-stub-start="${sentence.start}"]`)
        ?.scrollIntoView({
          block: 'center',
          behavior: prefersReducedMotion() ? 'auto' : 'smooth',
        });
    });
  }, [documentView, findActiveIndex, findMatches, findOpen, pdfState]);

  /** Page rectangles for the PDF matches; the current one paints stronger. */
  const findHighlights = useMemo<FindHighlight[]>(() => {
    if (!findOpen || pdfState.status !== 'ready' || pdfState.extraction === null) return [];
    const layout = pdfState.extraction.layout;
    return findMatches.map((match, index) => ({
      rects: rectsForRange(layout, match.start, match.end),
      current: index === findActiveIndex,
    }));
  }, [findActiveIndex, findMatches, findOpen, pdfState]);

  /** Stub sentence starts covering a match, with the current match separate. */
  const findSentenceMarks = useMemo(() => {
    const all = new Set<number>();
    const current = new Set<number>();
    if (!findOpen) return { all, current };

    findMatches.forEach((match, index) => {
      for (const sentence of STUB.sentences) {
        if (match.start < sentence.end && match.end > sentence.start) {
          all.add(sentence.start);
          if (index === findActiveIndex) current.add(sentence.start);
        }
      }
    });
    return { all, current };
  }, [findActiveIndex, findMatches, findOpen]);

  const findBar: PdfFindBarProps = {
    open: findOpen,
    query: findQuery,
    activeIndex: findActiveIndex,
    total: findMatches.length,
    onOpen: openFind,
    onClose: closeFind,
    onQueryChange: handleFindQueryChange,
    onNext: handleFindNext,
    onPrevious: handleFindPrevious,
  };

  const [annotationRows, setAnnotationRows] = useState<AnnotationRecord[]>([]);
  /** What the OCR merge reports about the highlights it moved or failed to move. */
  const [ocrReanchor, setOcrReanchor] = useState<OcrReanchorNotice | null>(null);
  /**
   * The rows for the open paper. Every annotation carries its source id, so a
   * route change hides the previous paper's highlights at once instead of
   * keeping them until the new load resolves.
   */
  const annotations = useMemo(
    () => annotationsForSource(annotationRows, effectiveSourceId),
    [annotationRows, effectiveSourceId],
  );
  /**
   * The merge callback runs from the OCR pipeline, so it reads the latest rows
   * through a ref rather than through a dependency that would rebuild it.
   */
  const annotationsRef = useRef(annotations);
  useEffect(() => {
    annotationsRef.current = annotations;
  }, [annotations]);

  const [annotationsLoading, setAnnotationsLoading] = useState(false);
  const [annotationError, setAnnotationError] = useState<ReaderErrorView | null>(null);
  const [selectedAnnotationId, setSelectedAnnotationId] = useState<string | null>(null);
  const [annotationFilter, setAnnotationFilter] = useState<AnnotationColor | 'all'>('all');
  const [selection, setSelection] = useState<TextSelectionSnapshot | null>(null);
  const [selectionBusy, setSelectionBusy] = useState(false);
  const [selectionError, setSelectionError] = useState<ReaderErrorView | null>(null);
  const [citeNotes, setCiteNotes] = useState<CiteNoteChoice[]>([]);
  const [citeLoading, setCiteLoading] = useState(false);
  const [citeSaving, setCiteSaving] = useState(false);
  const [citeError, setCiteError] = useState<ReaderErrorView | null>(null);
  const [citeSaved, setCiteSaved] = useState<CiteSaved | null>(null);
  /**
   * The confirmation flag read by the selectionchange listener. State updates
   * and effect re-subscription are async, but `handleCiteConfirm` clears the
   * native selection synchronously; the ref is set in the same tick so the
   * queued selectionchange cannot dismiss the "Cited in ..." panel.
   */
  const citeSavedRef = useRef(false);
  const [pendingDelete, setPendingDelete] = useState<{
    annotation: AnnotationRecord;
    deletedAt: number;
  } | null>(null);
  const [undoRemaining, setUndoRemaining] = useState(0);
  const pendingDeleteRef = useRef(pendingDelete);

  useEffect(() => {
    pendingDeleteRef.current = pendingDelete;
  }, [pendingDelete]);

  useEffect(() => {
    let cancelled = false;
    setAnnotationsLoading(true);
    setAnnotationError(null);
    setOcrReanchor(null);

    listAnnotations(effectiveSourceId)
      .then((rows) => {
        if (cancelled) return;
        setAnnotationRows(rows);
        setSelectedAnnotationId(null);
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setAnnotationRows([]);
        setAnnotationError(readerErrorView(error));
      })
      .finally(() => {
        if (!cancelled) setAnnotationsLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [effectiveSourceId]);

  /**
   * `?focus=` jump for an anchored ref. A PDF widens to Fit width only when the
   * user's zoom is below it, then centres the union of the page's rects and
   * pulses them. The stub has no canvas geometry, so it scrolls to the sentence
   * covering the stored char range and pulses it instead.
   */
  useEffect(() => {
    const ref = focusRef;
    if (ref === null || ref.anchor === null) return;
    if (focusJumpDoneRef.current === ref.id) return;

    const anchor = ref.anchor;

    if (documentView === 'stub') {
      const charStart = anchor.charStart;
      const charEnd = anchor.charEnd;
      if (charStart === null || charEnd === null || charEnd <= charStart) return;

      focusJumpDoneRef.current = ref.id;
      setStubFocus({ start: charStart, end: charEnd });

      const sentence =
        STUB.sentences.find(
          (candidate) => charStart < candidate.end && charEnd > candidate.start,
        ) ?? null;

      if (sentence !== null) {
        window.requestAnimationFrame(() => {
          const target = stubScrollRef.current?.querySelector<HTMLElement>(
            `[data-stub-start="${sentence.start}"]`,
          );
          target?.scrollIntoView({
            block: 'center',
            behavior: prefersReducedMotion() ? 'auto' : 'smooth',
          });
        });
      }

      setPulseKey((key) => key + 1);
      setAnnouncement(
        sentence === null
          ? 'Opened the cited passage in the stub document.'
          : `Opened the cited passage in paragraph ${sentence.paragraphNumber}.`,
      );
      return;
    }

    if (pdfState.status !== 'ready') return;
    const viewer = viewerRef.current;
    if (viewer === null) return;

    const rects = anchor.rects;
    const page = anchor.page ?? rects[0]?.page ?? 1;
    if (rects.length === 0) {
      focusJumpDoneRef.current = ref.id;
      setAnnouncement(`The cited passage on page ${page} has no rectangles to show.`);
      return;
    }

    focusJumpDoneRef.current = ref.id;

    const jump = (): void => {
      const liveViewer = viewerRef.current;
      if (liveViewer === null) return;

      const pageRects = rects.filter((rect) => rect.page === page);
      const placed = pageRects.length > 0 ? pageRects : rects;
      const top = Math.min(...placed.map((rect) => rect.y));
      const bottom = Math.max(...placed.map((rect) => rect.y + rect.h));
      const metrics = liveViewer.getJumpMetrics(page);

      liveViewer.setScrollTop(
        jumpScrollTarget({
          rectTopOnPage: (top + bottom) / 2,
          pageTop: metrics.pageTop,
          scale: metrics.scale,
          viewportHeight: metrics.viewportHeight,
        }),
      );
      setPulseKey((key) => key + 1);
      setAnnouncement(`Opened the cited passage on page ${page}.`);
    };

    const fit = viewer.getFitWidthScale();
    const current = viewer.getJumpMetrics(page).scale;
    if (fit > 0 && current < fit - 0.01) {
      viewer.fitWidth();
      // Two frames: one for the zoom state to render, one for the new page tops.
      window.requestAnimationFrame(() => window.requestAnimationFrame(jump));
      return;
    }

    jump();
  }, [documentView, focusRef, pdfState]);

  /**
   * A fresh selection starts a new annotation, so it also dismisses whatever
   * evidence highlight was up and invalidates the saved return offset (item 2
   * of the highlight lifecycle).
   */
  const handleTextSelected = useCallback(
    (snapshot: TextSelectionSnapshot) => {
      clearEvidenceHighlight();
      setSelection(snapshot);
      setSelectionError(null);
      citeSavedRef.current = false;
      setCiteSaved(null);
      setCiteError(null);
    },
    [clearEvidenceHighlight],
  );

  /**
   * The stub article has selectable text too, so the same toolbar (and the same
   * anchor path) works without a PDF. The sentence's `data-stub-start` gives the
   * original offset, and `STUB.index` turns it into a page for the resolver hint.
   */
  const handleStubSelection = useCallback(() => {
    const native = window.getSelection();
    if (native === null || native.isCollapsed || native.rangeCount === 0) return;

    const text = native.toString().trim();
    if (text.length === 0) return;

    const range = native.getRangeAt(0);
    const startNode = range.startContainer;
    const startElement =
      startNode instanceof Element ? startNode : (startNode.parentElement ?? null);
    const sentence = startElement?.closest<HTMLElement>('[data-stub-start]') ?? null;
    const start = sentence === null ? Number.NaN : Number(sentence.dataset.stubStart);
    if (sentence === null || !Number.isFinite(start)) return;

    const box = range.getBoundingClientRect();
    if (box.width === 0 && box.height === 0) return;

    handleTextSelected({
      text,
      page: STUB.index.pageAt(start),
      rect: { left: box.left, top: box.top, width: box.width, height: box.height },
    });
  }, [handleTextSelected]);

  /**
   * Close the selection toolbar with its cite sub-flow and drop the native
   * selection, so the browser's own highlight does not stay painted over the
   * text. Every dismissal path (Close, Escape, an outside press, scrolling)
   * goes through here.
   */
  const dismissSelection = useCallback(() => {
    setSelection(null);
    setSelectionError(null);
    citeSavedRef.current = false;
    setCiteSaved(null);
    setCiteError(null);
    const native = window.getSelection();
    if (native !== null && !native.isCollapsed) native.removeAllRanges();
  }, []);

  /**
   * The toolbar belongs to the selection it was opened for. Pressing elsewhere,
   * moving the document (scroll, page or zoom keys, a window resize) or losing
   * the selection dismisses it instead of leaving it floating over text that is
   * no longer where it pointed. A press, key or focus change inside the toolbar
   * is ignored: the note composer's textarea and the cite controls may collapse
   * the native selection when they take focus, and that must not close them.
   */
  useEffect(() => {
    if (selection === null) return undefined;

    const isInsideToolbar = (target: EventTarget | null): boolean =>
      target instanceof Element && target.closest('.selection-toolbar') !== null;

    const handlePointerDown = (event: PointerEvent): void => {
      if (isInsideToolbar(event.target)) return;
      // A press on a page starts a new selection; the release reports it again.
      dismissSelection();
    };

    const handleScroll = (event: Event): void => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (target.closest('.selection-toolbar') !== null) return;
      if (target.matches('.pdf-scroll, .reader-doc__scroll')) dismissSelection();
    };

    const handleSelectionChange = (): void => {
      // A saved citation clears the native selection while its confirmation
      // stays open; that is not the reader losing the selection.
      if (citeSavedRef.current) return;
      const active = document.activeElement;
      if (active instanceof Element && active.closest('.selection-toolbar') !== null) return;
      const native = window.getSelection();
      if (native === null || native.isCollapsed) dismissSelection();
    };

    const handleKeyDown = (event: KeyboardEvent): void => {
      if (isInsideToolbar(event.target)) return;
      // Escape is owned by the window handler, so the documented order (find,
      // shortcut sheet, selection toolbar, selected annotation, flyout,
      // evidence highlight, panes) wins instead of this bubble listener
      // dismissing the selection before the sheet or Find is reached.
      // Page and zoom keys move the document under a fixed toolbar.
      if (
        event.key === 'PageDown' ||
        event.key === 'PageUp' ||
        event.key === '+' ||
        event.key === '-' ||
        event.key === '0'
      ) {
        dismissSelection();
      }
    };

    window.addEventListener('pointerdown', handlePointerDown, true);
    window.addEventListener('scroll', handleScroll, true);
    window.addEventListener('resize', dismissSelection);
    document.addEventListener('selectionchange', handleSelectionChange);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('pointerdown', handlePointerDown, true);
      window.removeEventListener('scroll', handleScroll, true);
      window.removeEventListener('resize', dismissSelection);
      document.removeEventListener('selectionchange', handleSelectionChange);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [dismissSelection, selection]);

  const handleCreateAnnotation = useCallback(
    async (color: AnnotationColor, kind: 'highlight' | 'note', body?: string) => {
      if (selection === null) return;
      // A locally picked file is not the routed paper; its quotes must never be
      // written under that paper's source id.
      if (detached) return;
      const docIndex =
        pdfState.status === 'ready'
          ? pdfState.docIndex
          : documentView === 'stub'
            ? STUB.index
            : null;
      if (docIndex === null) {
        setSelectionError(
          readerNotice('Anchoring a selection needs the extracted text layer for this PDF.'),
        );
        return;
      }

      const resolved = anchorFromSelection(docIndex, selection.text, {
        pageHint: selection.page,
      });
      if (!resolved.ok) {
        setSelectionError(readerNotice(resolved.message));
        return;
      }

      const anchor = resolved.anchor;
      setSelectionBusy(true);
      setSelectionError(null);
      try {
        const record = await createAnnotation({
          sourceId: effectiveSourceId,
          anchor: {
            quote: anchor.quote,
            prefix: anchor.prefix,
            suffix: anchor.suffix,
            page: anchor.page,
            rects: anchor.rects,
            method: anchor.method === 'orphan' ? 'context' : anchor.method,
            confidence: anchor.confidence,
            charStart: anchor.charStart,
            charEnd: anchor.charEnd,
          },
          kind,
          color,
          ...(body === undefined ? {} : { body }),
        });
        setAnnotationRows((previous) => [...previous, record].sort(compareAnnotations));
        setSelectedAnnotationId(record.id);
        clearEvidenceHighlight();
        setSelection(null);
        setSelectionError(null);
        window.getSelection()?.removeAllRanges();
        setAnnouncement(
          resolved.partial === true
            ? 'Highlighted the parts of the selection that matched the text layer.'
            : `Added a ${color} ${kind} on page ${record.page}.`,
        );
      } catch (error: unknown) {
        setSelectionError(readerErrorView(error));
      } finally {
        setSelectionBusy(false);
      }
    },
    [effectiveSourceId, pdfState, selection, detached, documentView, clearEvidenceHighlight],
  );

  /** Why citing cannot start now; the composer shows this instead of guessing. */
  const citeBlockedReason = useMemo<string | null>(() => {
    if (detached) {
      return 'Import this PDF before citing a passage; a locally picked file is not in the library.';
    }
    if (sourceLookup === 'loading' || sourceLookup === 'idle') {
      return 'Looking up this paper in the library…';
    }
    if (sourceOverview === null) {
      return 'This paper is not in the library, so a passage cannot be cited into a note yet.';
    }
    if (projectId === undefined) {
      return 'Choose or create a project to file this citation in a note.';
    }
    return null;
  }, [detached, projectId, sourceLookup, sourceOverview]);

  const handleCiteOpen = useCallback(() => {
    setCiteError(null);
    citeSavedRef.current = false;
    setCiteSaved(null);

    if (projectId === undefined) {
      setCiteNotes([]);
      setCiteLoading(false);
      return;
    }

    setCiteLoading(true);
    listNotes(projectId)
      .then((notes) => {
        setCiteNotes(
          recentCiteNotes(notes).map((note) => ({
            id: note.id,
            title: note.title ?? '',
          })),
        );
      })
      .catch((error: unknown) => setCiteError(readerErrorView(error)))
      .finally(() => setCiteLoading(false));
  }, [projectId]);

  /**
   * Cites the current selection into a new or existing note. The anchor comes
   * from the same resolver the highlight flow uses, so the ref carries the
   * verbatim quote, its rectangle map and the char range the reader jumps to.
   */
  const handleCiteConfirm = useCallback(
    async (choice: { noteId: string | null; locator: string | null }) => {
      if (selection === null || citeSaving) return;
      if (citeBlockedReason !== null) {
        setCiteError(readerNotice(citeBlockedReason));
        return;
      }
      if (sourceOverview === null) {
        setCiteError(
          readerNotice('This paper is not in the library, so a passage cannot be cited yet.'),
        );
        return;
      }

      const docIndex =
        pdfState.status === 'ready'
          ? pdfState.docIndex
          : documentView === 'stub'
            ? STUB.index
            : null;
      if (docIndex === null) {
        setCiteError(readerNotice('Citing a passage needs the extracted text layer for this PDF.'));
        return;
      }

      const resolved = anchorFromSelection(docIndex, selection.text, {
        pageHint: selection.page,
      });
      if (!resolved.ok) {
        setCiteError(readerNotice(resolved.message));
        return;
      }

      const anchor = resolved.anchor;
      const locator = normalizeNoteRefLocator(choice.locator);
      const citeKey = sourceOverview.citeKey;

      setCiteSaving(true);
      setCiteError(null);
      try {
        let noteId: string;
        let noteTitle: string;

        if (choice.noteId === null) {
          const title = citeNoteTitle(sourceOverview.title);
          const created = await createNote({
            title,
            body: citeNoteBody({ quote: anchor.quote, citeKey, locator }),
            ...(projectId === undefined ? {} : { projectId }),
          });
          noteId = created.id;
          noteTitle = (created.title ?? '').trim() || title;
        } else {
          const note = await getNote(choice.noteId);
          noteTitle = (note.title ?? '').trim() || 'Untitled note';
          await updateNote({
            id: note.id,
            title: note.title,
            body: appendCiteMarker(note.body, citeKey, locator),
          });
          noteId = note.id;
        }

        await savePassageRef({
          noteId,
          sourceId: sourceOverview.id,
          quote: anchor.quote,
          locator,
          prefix: anchor.prefix,
          suffix: anchor.suffix,
          anchor: {
            page: anchor.page,
            rects: anchor.rects,
            method: anchor.method === 'orphan' ? 'context' : anchor.method,
            confidence: anchor.confidence,
            charStart: anchor.charStart,
            charEnd: anchor.charEnd,
          },
        });

        citeSavedRef.current = true;
        setCiteSaved({ noteId, noteTitle });
        window.getSelection()?.removeAllRanges();
        handleBacklinksChanged();
        setAnnouncement(
          resolved.partial === true
            ? `Cited the parts of the selection that matched the text layer in ${noteTitle}.`
            : `Cited the passage in ${noteTitle}.`,
        );
      } catch (error: unknown) {
        setCiteError(readerErrorView(error));
      } finally {
        setCiteSaving(false);
      }
    },
    [
      citeBlockedReason,
      citeSaving,
      documentView,
      handleBacklinksChanged,
      pdfState,
      projectId,
      selection,
      sourceOverview,
    ],
  );

  const flushPendingDelete = useCallback(
    async (pending: { annotation: AnnotationRecord; deletedAt: number }) => {
      try {
        await deleteAnnotation(pending.annotation.id);
      } catch (error: unknown) {
        setAnnotationError(readerErrorView(error));
        setAnnotationRows((previous) =>
          previous.some((annotation) => annotation.id === pending.annotation.id)
            ? previous
            : [...previous, pending.annotation].sort(compareAnnotations),
        );
      }
    },
    [],
  );

  /**
   * A route change reuses this page for another paper. A selection, its cite
   * flow and an undo toast belong to the paper they started on, so they are
   * settled before the next paper's rows render. A pending delete is committed,
   * never silently dropped, and Undo can no longer restore a row into the
   * previous paper's list.
   */
  const previousSourceIdRef = useRef(effectiveSourceId);
  useEffect(() => {
    if (previousSourceIdRef.current === effectiveSourceId) return;
    previousSourceIdRef.current = effectiveSourceId;

    dismissSelection();
    const pending = pendingDeleteRef.current;
    if (pending !== null) {
      setPendingDelete(null);
      void flushPendingDelete(pending);
    }
  }, [dismissSelection, effectiveSourceId, flushPendingDelete]);

  const handleDeleteAnnotation = useCallback(
    (annotation: AnnotationRecord) => {
      setAnnotationRows((previous) => previous.filter((row) => row.id !== annotation.id));
      setSelectedAnnotationId((previous) => (previous === annotation.id ? null : previous));
      setPendingDelete((previous) => {
        if (previous !== null) void flushPendingDelete(previous);
        return { annotation, deletedAt: Date.now() };
      });
    },
    [flushPendingDelete],
  );

  const handleUndoDelete = useCallback(() => {
    if (pendingDelete === null) return;
    const restored = pendingDelete.annotation;
    setPendingDelete(null);
    setAnnotationRows((previous) =>
      previous.some((annotation) => annotation.id === restored.id)
        ? previous
        : [...previous, restored].sort(compareAnnotations),
    );
    setAnnouncement('Annotation delete undone.');
  }, [pendingDelete]);

  useEffect(() => {
    if (pendingDelete === null) return undefined;

    const tick = (): void => {
      const windowState = undoWindow(Date.now(), pendingDelete.deletedAt);
      setUndoRemaining(windowState.remainingMs);
      if (!windowState.expired) return;
      setPendingDelete(null);
      void flushPendingDelete(pendingDelete);
    };
    tick();
    const timer = window.setInterval(tick, 200);
    return () => window.clearInterval(timer);
  }, [flushPendingDelete, pendingDelete]);

  // Leaving the reader commits a delete the user had not undone.
  useEffect(
    () => () => {
      const pending = pendingDeleteRef.current;
      if (pending !== null) {
        void deleteAnnotation(pending.annotation.id).catch(() => {
          // Best effort: the row stays for the next list, and purge can retry.
        });
      }
    },
    [],
  );

  const handleUpdateAnnotation = useCallback(
    (id: string, patch: { color?: AnnotationColor; body?: string }) => {
      void updateAnnotation({ id, ...patch })
        .then((updated) =>
          setAnnotationRows((previous) =>
            previous.map((annotation) => (annotation.id === updated.id ? updated : annotation)),
          ),
        )
        .catch((error: unknown) => setAnnotationError(readerErrorView(error)));
    },
    [],
  );

  const handleDeselectAnnotation = useCallback(() => {
    setSelectedAnnotationId(null);
    setAnnouncement('Annotation deselected.');
  }, []);

  const handleAnnotationSelect = useCallback(
    (annotation: AnnotationRecord) => {
      // Selecting a user annotation dismisses the evidence highlight and drops
      // the saved return offset, so the two paints are never mistaken for each
      // other (UX section 7).
      clearEvidenceHighlight();
      setSelectedAnnotationId(annotation.id);
      const rects = annotation.anchor?.rects ?? annotation.rects;
      const rect = rects[0];
      const page = annotation.anchor?.page ?? annotation.page;
      if (rect === undefined) {
        setAnnouncement(`Annotation on page ${page} has no rectangles to jump to.`);
        return;
      }

      const pageHeight =
        pdfState.status === 'ready'
          ? (pdfState.extraction?.layout.pages[page - 1]?.height ?? 0)
          : 0;
      const yFraction = pageHeight > 0 ? Math.min(1, Math.max(0, rect.y / pageHeight)) : 0;
      viewerRef.current?.scrollToLocation({ page, yFraction });
      setPulseKey((key) => key + 1);
      setAnnouncement(`Jumped to page ${page}.`);
    },
    [clearEvidenceHighlight, pdfState],
  );

  const handleLocateManually = useCallback(
    (annotation: AnnotationRecord) => {
      clearEvidenceHighlight();
      setSelectedAnnotationId(annotation.id);
      setAnnouncement(
        `Annotation on page ${annotation.page} could not be located; find it on that page.`,
      );
    },
    [clearEvidenceHighlight],
  );

  const annotationPaints = useMemo(
    () =>
      annotations
        .filter((annotation) => !isOrphanedAnnotation(annotation))
        .map((annotation) => ({
          id: annotation.id,
          color: annotation.color,
          rects: annotation.anchor?.rects ?? annotation.rects,
          quote: annotation.anchor?.quote ?? '',
        })),
    [annotations],
  );

  /**
   * The stub article has no page geometry, so its annotations are painted per
   * sentence instead of per rectangle. A stored char range covers the sentences
   * it overlaps; a seeded row whose range is empty is resolved from its quote
   * against `STUB.index`, the same index the cite flow uses. An annotation the
   * index cannot find paints nothing rather than guessing.
   */
  const stubAnnotationMarks = useMemo(() => {
    const marks = new Map<number, StubAnnotationMark[]>();
    if (documentView !== 'stub') return marks;

    for (const annotation of annotations) {
      const anchor = annotation.anchor;
      const quote = anchor?.quote ?? '';
      let start = anchor?.charStart ?? null;
      let end = anchor?.charEnd ?? null;
      if (start === null || end === null || end <= start) {
        const resolved = quote.trim().length === 0 ? null : resolveQuote(STUB.index, quote);
        if (resolved === null) continue;
        start = resolved.charStart;
        end = resolved.charEnd;
      }

      const spec = annotationColorSpec(annotation.color);
      const label = annotationAccessibleLabel(annotation.page, quote);
      const mark: StubAnnotationMark = {
        color: annotation.color,
        fill: spec.fill,
        outline: spec.outline,
        label,
        selected: annotation.id === selectedAnnotationId,
      };
      for (const sentence of STUB.sentences) {
        if (start >= sentence.end || end <= sentence.start) continue;
        const existing = marks.get(sentence.start);
        if (existing === undefined) {
          marks.set(sentence.start, [mark]);
        } else {
          // Two annotations can overlap one sentence; keep every colour so the
          // later one does not silently erase the earlier one.
          existing.push(mark);
        }
      }
    }
    return marks;
  }, [annotations, documentView, selectedAnnotationId]);

  /* ------------------------------------------------------------ brief state */

  const [briefState, setBriefState] = useState<BriefState>({ status: 'empty' });
  const [regeneratingSectionId, setRegeneratingSectionId] = useState<string | null>(null);
  /** A section regeneration that stopped before calling the provider. */
  const [regenerateFailure, setRegenerateFailure] = useState<BriefRegenerateFailure | null>(null);
  /** The monthly budget read with the provider; 0 means no check. */
  const budgetUsdRef = useRef(0);
  /** Set by `j`/`k` so the new brief row scrolls into view after it re-renders. */
  const claimRowScrollRef = useRef(false);
  /** Ignore a late pipeline result once a newer run or PDF replaced it. */
  const briefRunRef = useRef(0);

  // A route change starts a new document: drop the old PDF, brief, jump and
  // stored-file attempt before the read effect below runs for the new id.
  useEffect(() => {
    pdfLoadRunRef.current += 1;
    documentRequestRef.current += 1;
    attemptedSourcePdfRef.current = null;
    setPdfState({ status: 'idle' });
    setDetached(false);
    briefRunRef.current += 1;
    savedJumpRef.current = null;
    setJumpReturnVisible(false);
    setBriefState({ status: 'empty' });
    setPaperFingerprint(null);
    setActiveClaimId(null);
    setRegeneratingSectionId(null);
    setRegenerateFailure(null);
    setPulseKey(0);
    setAnnouncement('');
    setFindOpen(false);
    setFindQuery('');
    setFindDebouncedQuery('');
    setFindActiveIndex(-1);
  }, [effectiveSourceId]);

  /** One mock per reader session: document mode rotates its sentence picks. */
  const mockBriefProviderRef = useRef<LlmProvider | null>(null);
  const mockBriefProvider = useCallback((): LlmProvider => {
    if (mockBriefProviderRef.current === null) {
      mockBriefProviderRef.current = createMockProvider({ mode: 'document' });
    }
    return mockBriefProviderRef.current;
  }, []);

  /**
   * The provider metadata the chip shows and the one a click uses. It is
   * resolved again at click time, so a Settings change needs no reload. A
   * settings read failure is reported as an unavailable provider: it is never
   * papered over by the mock.
   */
  const resolveProviderNow = useCallback(async (): Promise<BriefProviderResolution> => {
    try {
      const settings = await getLlmSettings();
      budgetUsdRef.current = settings.monthlyBudgetUsd;
      return await resolveBriefProvider({
        settings: {
          provider: settings.provider,
          model: settings.model,
          baseUrl: settings.baseUrl,
        },
        getKey,
      });
    } catch (error) {
      // No settings were read, so no provider is named here; the id and model
      // are unused on the unavailable branch and only satisfy the union.
      return {
        kind: 'unavailable',
        id: 'mock',
        label: 'Provider settings',
        model: '',
        code: 'E_LLM_PROVIDER',
        reason: messageOf(error),
      };
    }
  }, []);

  const [briefResolution, setBriefResolution] = useState<BriefProviderResolution | null>(null);

  useEffect(() => {
    let cancelled = false;

    function refresh(): void {
      void resolveProviderNow().then((resolution) => {
        if (!cancelled) setBriefResolution(resolution);
      });
    }

    refresh();
    // Settings saves notify, so the chip follows Providers without a reload;
    // a click still re-resolves because a key may have been added or removed.
    const unsubscribe = subscribeLlmSettings(refresh);
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [resolveProviderNow]);

  /**
   * Provider metadata for the first-generate privacy gate. Only a resolved
   * mock or network provider is passed on; an unavailable provider must not be
   * shown as if it could run.
   */
  const briefProviderInfo = useMemo<BriefProviderInfo | null>(() => {
    if (briefResolution === null || briefResolution.kind === 'unavailable') return null;
    if (briefResolution.kind === 'mock') {
      return { id: 'mock', label: providerLabelForId('mock'), model: 'mock' };
    }
    return {
      id: briefResolution.id,
      label: briefResolution.label,
      model: briefResolution.model,
    };
  }, [briefResolution]);

  /** The actionable reason a configured provider cannot run, if any. */
  const briefProviderIssue = useMemo<BriefProviderIssue | null>(
    () =>
      briefResolution?.kind === 'unavailable'
        ? { code: briefResolution.code, reason: briefResolution.reason }
        : null,
    [briefResolution],
  );

  // One store per reader session; the runtime decides between SQLite and the
  // in-memory repository. Reopening a paper in the desktop build loads its
  // stored brief back after extraction.
  const briefStore = useMemo(() => createBriefStore(), []);

  const [paneState, setPaneState] = useState(readPaneState);
  /**
   * The brief is a column at and above the overlay breakpoint, where it opens
   * by default. Below it the brief floats over the document, so a fresh
   * small-window load must present the paper, not the overlay: it starts closed.
   * This is session state, not persisted, and a resize across the breakpoint
   * leaves whatever the user chose alone (they have the toggle).
   */
  const [briefOpen, setBriefOpen] = useState(() => window.innerWidth >= READER_BREAKPOINTS.overlay);
  /**
   * Closing the brief dismisses the evidence highlight: its context is gone
   * from the screen, so an outline left behind would be unexplained. A claim
   * jump that closes a floating pane on a narrow window sets the keep flag
   * first, because that close exists to reveal the jump target.
   */
  const briefWasOpenRef = useRef(briefOpen);
  const keepHighlightOnBriefCloseRef = useRef(false);
  useEffect(() => {
    if (briefWasOpenRef.current && !briefOpen) {
      if (keepHighlightOnBriefCloseRef.current) {
        keepHighlightOnBriefCloseRef.current = false;
      } else {
        clearEvidenceHighlight();
      }
    }
    briefWasOpenRef.current = briefOpen;
  }, [briefOpen, clearEvidenceHighlight]);
  /** The glyph-mode annotations flyout; not persisted. */
  const [annotationsOpen, setAnnotationsOpen] = useState(false);
  /**
   * Measured width of `.reader__body`. Only the effective widths come from it;
   * the user's stored widths in `paneState` are never overwritten.
   */
  const [bodyWidth, setBodyWidth] = useState(() => window.innerWidth);
  const bodyRef = useRef<HTMLDivElement>(null);
  /**
   * The user's annotation height and the rail height it is clamped against.
   * Only the stored height persists; a shrinking window reduces the effective
   * height on render and leaves the stored choice for the window growing back.
   */
  const [railSplitHeight, setRailSplitHeight] = useState(readRailSplit);
  const [railInnerHeight, setRailInnerHeight] = useState(0);
  const railRef = useRef<HTMLElement>(null);
  /**
   * The brief's grounding height and the room the pane leaves below its fixed
   * head. The stored height is the choice; the clamp on render keeps both
   * regions usable in the window at hand.
   */
  const [briefSplitHeight, setBriefSplitHeight] = useState(readBriefSplit);
  const [briefInnerHeight, setBriefInnerHeight] = useState(0);
  const shellMode = shellModeFor(viewportWidth);
  /**
   * What the auxiliary-pane fit reads: the measured body the panes share and the
   * stored widths the layout would spend. `fitAuxiliaryPanes` then uses the same
   * `readerBudget` + `fitPaneWidths` arithmetic the render below uses, so the
   * `reader--single-aux` class cannot disagree with the columns it hides.
   */
  const auxiliaryFitInput = useMemo<AuxiliaryPaneFit>(
    () => ({
      availableWidth: bodyWidth,
      widths: paneState,
      mode: shellMode,
      railCollapsed: paneState.railCollapsed,
    }),
    [bodyWidth, paneState, shellMode],
  );
  /** `?` sheet; non-modal, so the panes behind it keep working. */
  const [shortcutsOpen, setShortcutsOpen] = useState(false);

  useEffect(() => {
    const onResize = (): void => setViewportWidth(window.innerWidth);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  // The plan's pane widths fit the space the body actually has, not the window:
  // the shell rail and toolbar already took theirs. A missing element (first
  // paint, a detached test render) falls back to the window width.
  useEffect(() => {
    const element = bodyRef.current;
    if (element === null) {
      const measure = (): void => setBodyWidth(window.innerWidth);
      measure();
      window.addEventListener('resize', measure);
      return () => window.removeEventListener('resize', measure);
    }

    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      setBodyWidth(entry === undefined ? window.innerWidth : entry.contentRect.width);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  // The rail's own height, so the split can clamp the annotation panel to the
  // room the window leaves. A layout effect measures before the first paint, so
  // a stored tall split does not overflow for one frame on reload; the observer
  // then follows window resizes and the rail being shown or hidden.
  useLayoutEffect(() => {
    const element = railRef.current;
    if (element === null) return undefined;

    const measure = (): void => setRailInnerHeight(element.clientHeight);
    measure();

    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  // The brief's split measures the pane below its fixed head. The head's own
  // height changes with the view (the stub's TL;DR wraps), so it is observed
  // too; a hidden pane reports 0 and the model keeps the stored height until
  // the observer sees a real one.
  useLayoutEffect(() => {
    const element = briefPaneRef.current;
    if (element === null) return undefined;

    const measure = (): void => {
      const head = element.querySelector<HTMLElement>(':scope > .brief__head');
      setBriefInnerHeight(element.clientHeight - (head?.offsetHeight ?? 0));
    };
    measure();

    const observer = new ResizeObserver(measure);
    observer.observe(element);
    const head = element.querySelector<HTMLElement>(':scope > .brief__head');
    if (head !== null) observer.observe(head);
    return () => observer.disconnect();
  }, [documentView]);

  // The flyout only exists in glyph mode; leaving it behind would reopen on a
  // later narrow window.
  useEffect(() => {
    if (shellMode === 'full') setAnnotationsOpen(false);
  }, [shellMode]);

  // A window or body that cannot fit both auxiliary panes keeps one: a resize
  // closes the older one, while opening a pane goes through the toggles below.
  // The fit reads the measured body and the stored widths, so the decision
  // matches the columns `fitPaneWidths` lays out.
  useEffect(() => {
    const fitted = fitAuxiliaryPanes(
      { brief: briefOpen, notes: notesOpen },
      auxiliaryFitInput,
      lastAuxPaneOpened.current,
    );
    if (fitted.brief !== briefOpen) setBriefOpen(fitted.brief);
    if (fitted.notes !== notesOpen) setNotesOpen(fitted.notes);
  }, [auxiliaryFitInput, briefOpen, notesOpen]);

  /**
   * The toolbar's Sections toggle. The button stays mounted while the rail is
   * hidden, so focus stays on it after the rail closes.
   */
  const handleToggleRail = useCallback(() => {
    setPaneState((previous) => {
      const next = { ...previous, railCollapsed: !previous.railCollapsed };
      writePaneState(next);
      return next;
    });
  }, []);

  const handleToggleAnnotations = useCallback(() => {
    // In the glyph modes the flyout takes the slot the brief floats in, so
    // opening it yields the brief instead of stacking two opaque panels (and
    // leaving a sliver of the lower one visible). The toggle state stays
    // honest: the Brief button flips with the pane it controls.
    if (!annotationsOpen && shellMode !== 'full') setBriefOpen(false);
    setAnnotationsOpen((open) => !open);
  }, [annotationsOpen, shellMode]);

  /**
   * Reveal the inspector that owns the selection. In the glyph modes that is
   * the annotations flyout, which yields the brief slot exactly as the toolbar
   * toggle does; in full mode it is the rail, expanded when it was collapsed.
   * A highlight clicked on the page must never select into nothing.
   */
  const revealAnnotationInspector = useCallback(() => {
    if (shellMode !== 'full') {
      if (!annotationsOpen) setBriefOpen(false);
      setAnnotationsOpen(true);
      return;
    }
    setPaneState((previous) => {
      if (!previous.railCollapsed) return previous;
      const next = { ...previous, railCollapsed: false };
      writePaneState(next);
      return next;
    });
  }, [annotationsOpen, shellMode]);

  /**
   * A click on a highlight selects it exactly as a rail row does, so the
   * inspector editor and its Delete action are one click away. It does not
   * jump: the passage is already under the pointer, and a multi-page
   * annotation would otherwise move the reader to its first page.
   */
  const handleHighlightSelect = useCallback(
    (id: string) => {
      const annotation = annotations.find((row) => row.id === id);
      if (annotation === undefined) return;
      setSelectedAnnotationId(id);
      // A colour filter can hide the row this selection needs; show every row
      // again rather than selecting something the rail cannot display.
      setAnnotationFilter((current) =>
        current === 'all' || current === annotation.color ? current : 'all',
      );
      revealAnnotationInspector();
      // Selecting a user annotation dismisses the evidence highlight so the
      // two paints are never mistaken for each other.
      clearEvidenceHighlight();
      setAnnouncement(`Selected the annotation on page ${annotation.page}.`);
    },
    [annotations, clearEvidenceHighlight, revealAnnotationInspector],
  );

  const handleToggleBrief = useCallback(() => {
    const open = !briefOpen;
    if (open) lastAuxPaneOpened.current = 'brief';
    const fitted = fitAuxiliaryPanes(
      { brief: open, notes: notesOpen },
      auxiliaryFitInput,
      open ? 'brief' : null,
    );
    setBriefOpen(fitted.brief);
    setNotesOpen(fitted.notes);
  }, [auxiliaryFitInput, briefOpen, notesOpen]);

  /**
   * The toolbar toggles own their panes and stay mounted while a pane is
   * hidden, so they are where focus goes when a pane closes from its own Close
   * button or Escape. Without this the focused element unmounts and focus drops
   * to `<body>`, losing the keyboard position.
   */
  const notesToggleRef = useRef<HTMLButtonElement>(null);
  const annotationsToggleRef = useRef<HTMLButtonElement>(null);
  const focusPaneToggle = useCallback((target: RefObject<HTMLButtonElement | null>): void => {
    window.requestAnimationFrame(() => target.current?.focus());
  }, []);

  const closeNotes = useCallback(() => {
    setNotesOpen(false);
    focusPaneToggle(notesToggleRef);
  }, [focusPaneToggle]);

  const closeAnnotations = useCallback(() => {
    setAnnotationsOpen(false);
    focusPaneToggle(annotationsToggleRef);
  }, [focusPaneToggle]);

  const handleToggleNotes = useCallback(() => {
    const open = !notesOpen;
    if (open) lastAuxPaneOpened.current = 'notes';
    const fitted = fitAuxiliaryPanes(
      { brief: briefOpen, notes: open },
      auxiliaryFitInput,
      open ? 'notes' : null,
    );
    setBriefOpen(fitted.brief);
    setNotesOpen(fitted.notes);
  }, [auxiliaryFitInput, briefOpen, notesOpen]);

  /**
   * Reveal the brief pane and put focus on its heading. The document's failure
   * state offers this so a load error is not a dead end; it adds no key binding,
   * so Escape keeps its restore-jump meaning.
   */
  const handleBackToBrief = useCallback(() => {
    lastAuxPaneOpened.current = 'brief';
    const fitted = fitAuxiliaryPanes({ brief: true, notes: notesOpen }, auxiliaryFitInput, 'brief');
    setBriefOpen(fitted.brief);
    setNotesOpen(fitted.notes);

    // One frame lets a pane that was display:none take its place before focus.
    window.requestAnimationFrame(() => {
      const pane = briefPaneRef.current;
      if (pane === null) return;
      pane.scrollIntoView({
        block: 'nearest',
        behavior: prefersReducedMotion() ? 'auto' : 'smooth',
      });
      pane.querySelector<HTMLElement>('[data-brief-focus]')?.focus({ preventScroll: true });
    });
  }, [auxiliaryFitInput, notesOpen]);

  /** A `n` that had to open the margin first focuses the composer once mounted. */
  const pendingComposerFocus = useRef(false);

  /** Put the caret in the margin's title field, reopening a collapsed composer. */
  const focusNoteComposer = useCallback((): void => {
    const input = document.getElementById('reader-notes-composer-title');
    if (input instanceof HTMLInputElement) {
      input.focus();
      return;
    }

    const reopen = document.querySelector<HTMLButtonElement>('#reader-notes .reader-notes__write');
    if (reopen === null) return;
    reopen.click();
    requestAnimationFrame(() => {
      document.getElementById('reader-notes-composer-title')?.focus();
    });
  }, []);

  /** `n`: open the notes margin when it is closed, then focus its composer. */
  const openNoteComposer = useCallback((): void => {
    if (notesOpen) {
      focusNoteComposer();
      return;
    }
    lastAuxPaneOpened.current = 'notes';
    pendingComposerFocus.current = true;
    // Fit both panes in one update, as the toggle does: a second render that
    // closes the brief afterwards would remount the margin and drop the focus
    // the effect below just placed.
    const fitted = fitAuxiliaryPanes({ brief: briefOpen, notes: true }, auxiliaryFitInput, 'notes');
    setBriefOpen(fitted.brief);
    setNotesOpen(fitted.notes);
  }, [auxiliaryFitInput, briefOpen, focusNoteComposer, notesOpen]);

  useEffect(() => {
    if (!notesOpen || !pendingComposerFocus.current) return;
    pendingComposerFocus.current = false;
    focusNoteComposer();
  }, [focusNoteComposer, notesOpen]);

  const [readingStatus, setReadingStatus] = useState<ReadingStatus>(() =>
    sourceId === undefined ? 'read' : 'unread',
  );
  const readingStatusRef = useRef(readingStatus);
  /** The source whose status the user changed by hand in this session. */
  const manualStatusSourceRef = useRef<string | null>(null);

  useEffect(() => {
    readingStatusRef.current = readingStatus;
  }, [readingStatus]);

  // Start from the library's stored status. A manual change made while the
  // overview was loading must not be replaced when it arrives, so the ref above
  // marks the source the user already chose for.
  useEffect(() => {
    if (manualStatusSourceRef.current === effectiveSourceId) return;
    const stored =
      sourceOverview !== null && sourceOverview.id === effectiveSourceId
        ? sourceOverview.readingStatus
        : sourceId === undefined
          ? 'read'
          : 'unread';
    readingStatusRef.current = stored;
    setReadingStatus(stored);
  }, [effectiveSourceId, sourceId, sourceOverview]);

  /**
   * Writes one status change to the library. Desktop only, and never for the
   * sample or a detached file: those have no library row. Automatic traffic
   * keeps the monotonic rule; the dropdown sends `manual: true` and may lower
   * the stored status. A failed write leaves this session's chip alone.
   */
  const persistReadingStatus = useCallback(
    (next: ReadingStatus, manual: boolean): void => {
      if (!isTauriRuntime() || sourceId === undefined || isSampleSource) return;
      void setSourceReadingStatus(sourceId, next, { manual }).catch(() => {
        // The reader still shows the session status; the next transition retries.
      });
    },
    [isSampleSource, sourceId],
  );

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
  // No claim is active on mount: the stub highlights only after the reader
  // picks one with a click or `j`/`k` (UX section 7).
  const [activeId, setActiveId] = useState<string | null>(null);
  const activeEntry = entries.find((entry) => entry.claim.id === activeId) ?? null;
  const grounded = entries.filter((entry) => entry.resolved !== null).length;

  // Closing the brief clears the stub highlight too, as it does for a PDF.
  const stubBriefWasOpenRef = useRef(briefOpen);
  useEffect(() => {
    if (stubBriefWasOpenRef.current && !briefOpen) setActiveId(null);
    stubBriefWasOpenRef.current = briefOpen;
  }, [briefOpen]);

  // Starting a selection on the stub text clears the claim highlight.
  useEffect(() => {
    if (selection !== null) setActiveId(null);
  }, [selection]);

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

  /**
   * Opens one PDF's bytes, whether they came from a picked file or the stored
   * copy of a routed source. `pdfLoadRunRef` makes a route change or a newer
   * pick abandon the older document instead of publishing it late.
   */
  const loadPdfBytes = useCallback(
    async (bytes: Uint8Array, fileName: string, local: boolean): Promise<void> => {
      const loadRun = (pdfLoadRunRef.current += 1);
      setDetached(local);
      setPdfState({ status: 'loading', phase: 'opening' });
      // A brief belongs to the document it was grounded in: drop it together
      // with any jump and pulse state as soon as another PDF is chosen.
      briefRunRef.current += 1;
      const briefRun = briefRunRef.current;
      savedJumpRef.current = null;
      setJumpReturnVisible(false);
      setBriefState({ status: 'empty' });
      setActiveClaimId(null);
      setRegeneratingSectionId(null);
      setRegenerateFailure(null);
      setPulseKey(0);
      setAnnouncement('');
      pdfBytesRef.current = null;

      // Owns the document between opening it and handing it to ready state;
      // anything that throws in between must release it.
      let openedDoc: PdfDocument | null = null;

      try {
        // pdf.js may transfer the buffer to its worker while opening; keep one
        // copy for extraction and another for the OCR action that may follow.
        const bytesForOcr = bytes.slice();
        const extractionBytes = bytesForOcr.slice();
        const doc = await openDocument(bytes);
        openedDoc = doc;
        if (loadRun !== pdfLoadRunRef.current) {
          void releasePdfDocument(doc);
          openedDoc = null;
          return;
        }
        pdfBytesRef.current = bytesForOcr;

        setPdfState({ status: 'loading', phase: 'extracting' });

        let extraction: ExtractionResult | null = null;
        let extractionError: string | null = null;
        let sections: SectionNode[] = [];
        let docIndex: DocIndex | null = null;
        let briefSections: BriefPromptSection[] = [];
        let fromCache = false;

        try {
          const pdfjs = await loadPdfJsHandle();
          pdfJsRef.current = pdfjs;
          if (!local && sourceId !== undefined) {
            const loaded = await loadExtraction({
              sourceId: effectiveSourceId,
              bytes: extractionBytes,
              extractor: createPdfJsExtractor(),
              extractOptions: { pdfjs },
            });
            extraction = loaded.extraction;
            fromCache = loaded.fromCache;
          } else {
            extraction = await extractPaper(extractionBytes, { pdfjs });
          }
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
          docIndex = index;
          briefSections = buildPromptSections(extraction.docText, sections);
        } catch (error) {
          // Keep the code visible beside the extractor's own sentence; the
          // reader shows "Text extraction failed: <code>: <sentence>".
          extractionError =
            error instanceof PdfExtractionError
              ? `${error.code}: ${messageOf(error)}`
              : messageOf(error);
        }

        if (loadRun !== pdfLoadRunRef.current) {
          void releasePdfDocument(doc);
          openedDoc = null;
          return;
        }

        setPdfState({
          status: 'ready',
          doc,
          fileName,
          extraction,
          extractionError,
          sections,
          docIndex,
          briefSections,
        });
        setPdfEpoch((epoch) => epoch + 1);
        setPdfPage(1);

        // A stored paper's extracted text feeds the search index once per open.
        // Best effort: a failure leaves the previous body in place and the next
        // launch's backfill retries. Only sizes are logged, never paper text.
        // A cache hit already has its body stored, so only a recomputation
        // writes it again.
        const extractedText = extraction === null ? null : extraction.docText;
        if (!local && !fromCache && extractedText !== null && isTauriRuntime()) {
          void indexSourceBody(effectiveSourceId, extractedText).catch((error: unknown) => {
            console.warn('Reading index was not updated.', {
              sourceIdChars: effectiveSourceId.length,
              textChars: extractedText.length,
              errorChars: messageOf(error).length,
            });
          });
        }

        // Restore a previously stored brief for this source. The content hash
        // keeps a brief from another version of the same file off the pane, and
        // a locally picked file has no library identity to load against. When
        // the newest record no longer matches the current text or prompt
        // family it is still shown, marked outdated: an empty pane would throw
        // away a brief the reader already paid for.
        if (!local && extraction !== null && docIndex !== null && briefSections.length > 0) {
          try {
            const stored = await briefStore.load(sourceId ?? fileName);
            if (
              stored !== null &&
              briefRunRef.current === briefRun &&
              loadRun === pdfLoadRunRef.current
            ) {
              // Hash with the same abstract the generation call will use, so a
              // stored brief for this paper, prompt version and model is found
              // again instead of being missed by a different key.
              const contentHash = await briefContentHash(
                docIndex.norm,
                briefSections,
                promptAbstractFor(paperAbstract, briefSections),
              );
              if (briefRunRef.current === briefRun && loadRun === pdfLoadRunRef.current) {
                const selection = selectStoredBriefForRestore(stored, {
                  contentHash,
                  promptVersions: CURRENT_PROMPT_VERSIONS,
                });
                if (selection.status !== 'none') {
                  const restored: GroundedBriefReady = {
                    status: 'ready',
                    contentHash: selection.record.contentHash,
                    promptVersion: selection.record.promptVersion,
                    model: selection.record.model,
                    brief: selection.record.brief,
                    anchors: selection.record.anchors,
                    coverage: selection.record.coverage,
                    usage: selection.record.usage,
                    attempts: selection.record.attempts,
                    createdAt: selection.record.createdAt,
                    cached: true,
                    regeneratedSectionId: null,
                  };
                  setBriefState({
                    status: 'ready',
                    result: restored,
                    ...(selection.status === 'outdated' ? { outdated: true } : {}),
                  });
                  // No claim is active on restore: the highlight appears only
                  // after the user activates a claim (UX section 7).
                  setActiveClaimId(null);
                }
              }
            }
          } catch {
            // A store failure leaves the empty pane; generation still works.
          }
        }

        // Ready state keeps the document; the release effect owns it from here.
        openedDoc = null;
      } catch (error) {
        if (openedDoc !== null) {
          void releasePdfDocument(openedDoc);
          openedDoc = null;
        }
        if (loadRun !== pdfLoadRunRef.current) return;
        setPdfState({
          status: 'error',
          code: error instanceof PdfRenderError ? error.code : 'E_PDF_LOAD',
          message: messageOf(error),
        });
      }
    },
    [briefStore, effectiveSourceId, paperAbstract, sourceId],
  );

  const handleOpenFile = useCallback(
    async (file: File) => {
      const request = (documentRequestRef.current += 1);
      try {
        const bytes = new Uint8Array(await file.arrayBuffer());
        if (request !== documentRequestRef.current) return;
        await loadPdfBytes(bytes, file.name, true);
      } catch (error) {
        if (request !== documentRequestRef.current) return;
        setPdfState({
          status: 'error',
          code: 'E_IO',
          message: messageOf(error),
        });
      }
    },
    [loadPdfBytes],
  );

  // A routed paper opens from its stored file, once per source id. The lookup
  // has to answer first: a missing row keeps the honest "not in the library"
  // state, and the sample route never asks for bytes.
  useEffect(() => {
    const alreadyAttempted = attemptedSourcePdfRef.current === effectiveSourceId;
    if (
      !shouldReadStoredPdf({
        routed: routedSource,
        sample: isSampleSource,
        lookup: sourceLookup,
        alreadyAttempted,
      })
    ) {
      return undefined;
    }

    attemptedSourcePdfRef.current = effectiveSourceId;
    const request = (documentRequestRef.current += 1);
    let cancelled = false;
    setPdfState({ status: 'loading', phase: 'opening' });

    readSourcePdf(effectiveSourceId)
      .then((pdf) => {
        if (cancelled || request !== documentRequestRef.current) return undefined;
        return loadPdfBytes(pdf.bytes, sourceOverview?.title ?? 'Stored PDF', false);
      })
      .catch((error: unknown) => {
        if (cancelled || request !== documentRequestRef.current) return;
        const failure = storedPdfFailureText(error, isTauriRuntime());
        setPdfState({ status: 'error', code: failure.code, message: failure.message });
      });

    return () => {
      cancelled = true;
    };
  }, [
    effectiveSourceId,
    isSampleSource,
    loadPdfBytes,
    routedSource,
    sourceLookup,
    sourceOverview?.title,
  ]);

  const activeDoc = pdfState.status === 'ready' ? pdfState.doc : null;
  useEffect(() => {
    if (activeDoc === null) return undefined;
    return () => {
      void releasePdfDocument(activeDoc);
    };
  }, [activeDoc]);

  // The bytes are kept only for the session's OCR action, never past unmount.
  useEffect(
    () => () => {
      pdfBytesRef.current = null;
    },
    [],
  );

  const pageSizes = useMemo(() => {
    if (pdfState.status !== 'ready' || pdfState.extraction === null) return undefined;
    return pdfState.extraction.layout.pages.map((page) => ({
      width: page.width,
      height: page.height,
    }));
  }, [pdfState]);

  const statusText = useMemo(() => {
    if (pdfState.status === 'idle') return 'Stub document — no PDF loaded';
    if (pdfState.status === 'loading') {
      return pdfState.phase === 'opening' ? 'Opening PDF…' : 'Extracting text…';
    }
    if (pdfState.status === 'error') return `PDF error — ${pdfState.code}`;

    const pages = pdfState.extraction?.layout.pageCount ?? pdfState.doc.numPages;
    if (pdfState.extraction === null) {
      return `${pages} pages — text extraction failed`;
    }
    const items = pdfState.extraction.layout.items.length;
    return `${pages} pages — ${items} items — ${pdfState.sections.length} sections detected`;
  }, [pdfState]);

  /**
   * M6-01 density verdict for the open document. Computed from the extraction
   * the reader already has; the threshold is the shared one in
   * `services/pdf/diagnostics`.
   */
  const density = useMemo(() => {
    if (pdfState.status !== 'ready' || pdfState.extraction === null) return null;
    const { docText, pages, layout } = pdfState.extraction;
    return densityFromCounts({
      pages: layout.pageCount,
      textPages: pages.filter((range) => range.charEnd > range.charStart).length,
      totalChars: docText.length,
    });
  }, [pdfState]);

  const thinPages = useMemo(
    () =>
      pdfState.status === 'ready' && pdfState.extraction !== null
        ? pickThinPages(pdfState.extraction, MIN_CHARS_PER_PAGE)
        : [],
    [pdfState],
  );

  /* ------------------------------------------------------- text recognition */

  /** True once a ready brief predates the recognised text. */
  const [ocrBriefStale, setOcrBriefStale] = useState(false);
  const briefReadyRef = useRef(false);
  useEffect(() => {
    briefReadyRef.current = briefState.status === 'ready';
    if (briefState.status !== 'ready') setOcrBriefStale(false);
  }, [briefState.status]);

  /**
   * Replace the open document's text with the recognised pages. The density
   * memo above and every anchor consumer read `pdfState.extraction`, so this
   * one replacement updates all of them; anchors are not re-resolved here (a
   * later task owns that) and the stored brief is only flagged as stale.
   */
  const handleOcrMerged = useCallback(
    (merged: ExtractionResult): void => {
      const index = buildDocIndex({ docText: merged.docText, layout: merged.layout });
      const mergedSections = detectSections({
        items: merged.layout.items,
        docText: merged.docText,
        norm: index.norm,
        segments: index.segments,
      });
      const mergedBriefSections = buildPromptSections(merged.docText, mergedSections);

      setPdfState((current) =>
        current.status === 'ready'
          ? {
              ...current,
              extraction: merged,
              extractionError: null,
              sections: mergedSections,
              docIndex: index,
              briefSections: mergedBriefSections,
            }
          : current,
      );
      setOcrBriefStale(briefReadyRef.current);

      // The page geometry changed under every highlight, so the brief and
      // cited-passage outlines are dropped rather than left on stale rects.
      // Annotation rows are re-anchored below.
      clearEvidenceHighlight();

      // The page text changed, so the stored FTS body is replaced. Same best
      // effort handling and size-only logging as the load path.
      if (!detached && isTauriRuntime()) {
        void indexSourceBody(effectiveSourceId, merged.docText).catch((error: unknown) => {
          console.warn('Reading index was not updated.', {
            sourceIdChars: effectiveSourceId.length,
            textChars: merged.docText.length,
            errorChars: messageOf(error).length,
          });
        });
      }

      // The page text changed underneath the stored anchors. Re-find each
      // quote against the merged index and move the row best effort; the merge
      // is never gated on the writes. Only counts reach the status line.
      const plan = planAnnotationReanchor(annotationsRef.current, index);
      if (plan.updates.length > 0 || plan.orphans.length > 0) {
        void applyAnnotationReanchor(plan)
          .then((applied) => {
            if (applied.records.length > 0) {
              setAnnotationRows((previous) => {
                const updatedRows = new Map(
                  applied.records.map((record) => [record.id, record] as const),
                );
                return previous
                  .map((row) => updatedRows.get(row.id) ?? row)
                  .sort(compareAnnotations);
              });
            }
            setOcrReanchor({
              moved: applied.moved,
              orphaned: applied.orphaned,
              failed: applied.failed,
            });
          })
          .catch((error: unknown) => {
            console.warn('Highlights were not re-anchored.', {
              updates: plan.updates.length,
              orphans: plan.orphans.length,
              errorChars: messageOf(error).length,
            });
          });
      }
    },
    [detached, effectiveSourceId, clearEvidenceHighlight],
  );

  const ocr = useOcrRun(
    {
      bytes: pdfBytesRef.current,
      sourceId: detached ? null : (sourceId ?? null),
      extraction: pdfState.status === 'ready' ? pdfState.extraction : null,
      pdfjs: pdfJsRef.current ?? undefined,
    },
    { onMerged: handleOcrMerged },
  );

  /** A new run must not carry the previous run's re-anchor counts. */
  useEffect(() => {
    if (ocr.state.status === 'running') setOcrReanchor(null);
  }, [ocr.state.status]);

  const ocrDisabledReason =
    pdfBytesRef.current === null
      ? 'The page images are unavailable for this file.'
      : thinPages.length === 0
        ? 'Every page already has a text layer.'
        : null;

  /* ----------------------------------------------------- brief generation */

  const briefClaims = useMemo(() => {
    if (briefState.status !== 'ready') return [];
    return briefState.result.brief.sections.flatMap((section) => section.claims);
  }, [briefState]);

  const briefPaneState = useMemo<BriefPaneState>(() => {
    if (briefState.status !== 'empty') return briefState;
    const ready = pdfState.status === 'ready' ? pdfState : null;
    return {
      status: 'empty',
      disabledReason: generateDisabledReason({
        hasPdf: ready !== null,
        hasExtraction: ready !== null && ready.docIndex !== null,
        sectionCount: ready?.briefSections.length ?? 0,
        detached,
      }),
    };
  }, [briefState, detached, pdfState]);

  /**
   * True when the detected outline named back matter that the prompt filter
   * left out. `withoutBackMatter` may keep everything when the detector marked
   * too much, so the notice keys on a back-matter section actually missing from
   * `briefSections`, not on the role alone.
   */
  const backMatterExcluded = useMemo(() => {
    if (pdfState.status !== 'ready') return false;
    const promptIds = new Set(pdfState.briefSections.map((section) => section.id));
    return pdfState.sections.some(
      (section) =>
        section.parent === null &&
        section.charEnd > section.charStart &&
        isBackMatterSection(section) &&
        !promptIds.has(section.id),
    );
  }, [pdfState]);

  /**
   * True when the restored brief is older than the current text or prompt
   * family. Its claims stay readable and its stored anchors are never rewritten
   * on view; the pane says so and disables section regeneration.
   */
  const briefOutdated = briefState.status === 'ready' && briefState.outdated === true;

  /**
   * True when the ready brief was written from older paper details. Derived in
   * render from the restored brief and the current library metadata, never
   * inside the PDF loader: metadata arriving later must flag the brief, not
   * reload the document.
   */
  const paperDetailsChanged =
    !briefOutdated &&
    briefState.status === 'ready' &&
    briefPaperDetailsChanged(briefState.result.brief, paperFingerprint);

  /**
   * Every anchor of the active claim. A claim can carry several quotes (and
   * each anchor several rects), and the highlight must show all of them; only
   * the jump centres on one anchor, because a claim spanning pages has no
   * single union worth centring on.
   */
  const activeAnchors = useMemo(() => {
    if (briefState.status !== 'ready' || activeClaimId === null) return [];
    return anchorsForClaim(briefState.result.anchors, activeClaimId);
  }, [activeClaimId, briefState]);

  const briefHighlightAnchor = useMemo(() => {
    const rects = activeAnchors.flatMap((anchor) => anchor.rects);
    if (rects.length === 0) return null;
    return { rects };
  }, [activeAnchors]);

  /**
   * The active claim wins over an open `?focus=` passage: activating a claim is
   * a newer, explicit request, so it replaces the cited highlight rather than
   * being hidden under it.
   */
  const focusHighlightAnchor = useMemo(() => {
    const anchor = focusRef?.anchor;
    if (anchor === null || anchor === undefined || anchor.rects.length === 0) return null;
    return { rects: anchor.rects };
  }, [focusRef]);

  const highlightAnchor = briefHighlightAnchor ?? focusHighlightAnchor;

  // `j`/`k` move the active claim and the document highlight through
  // `activeClaimId`; only those keys pull the brief row itself into view.
  useEffect(() => {
    if (!claimRowScrollRef.current) return;
    claimRowScrollRef.current = false;
    if (activeClaimId === null) return;
    document.querySelector<HTMLElement>(`[data-claim-id="${activeClaimId}"]`)?.scrollIntoView({
      block: 'nearest',
      behavior: prefersReducedMotion() ? 'auto' : 'smooth',
    });
  }, [activeClaimId]);

  const handleGenerateBrief = useCallback(
    async (mode?: BriefGenerationMode) => {
      if (detached) return;
      if (pdfState.status !== 'ready' || pdfState.docIndex === null) return;
      const { docIndex, fileName, briefSections } = pdfState;

      const run = briefRunRef.current + 1;
      briefRunRef.current = run;
      savedJumpRef.current = null;
      setActiveClaimId(null);
      setRegenerateFailure(null);
      setBriefState({ status: 'loading' });

      // The library row names the paper to the model, and a missing author list
      // or year renders as `Unknown` in the prompt. The lookup the page started
      // may still be in flight when a restored brief is already on screen, so
      // wait for it instead of writing placeholders into the new brief;
      // `missing` and `failed` are settled answers and send none.
      const overview =
        sourceOverview !== null && sourceOverview.id === effectiveSourceId
          ? sourceOverview
          : sourceLookup === 'idle' || sourceLookup === 'loading'
            ? await getSourceOverview(effectiveSourceId).catch(() => null)
            : null;
      if (briefRunRef.current !== run) return;
      const paper = overview !== null && overview.id === effectiveSourceId ? overview : null;

      const resolution = await resolveProviderNow();
      if (briefRunRef.current !== run) return;
      setBriefResolution(resolution);

      if (resolution.kind === 'unavailable') {
        // Never fall back to the mock: a missing key must be visible.
        setBriefState({
          status: 'failed',
          error: { code: resolution.code, message: resolution.reason, issues: [] },
          issues: [],
          hint: resolution.reason,
        });
        return;
      }

      const provider = resolution.kind === 'mock' ? mockBriefProvider() : resolution.provider;
      const model = resolution.kind === 'mock' ? 'mock' : resolution.model;

      // A configured budget is checked once per session's usage read, before the
      // provider is called. Browser mode has no stored usage, so the check is a
      // no-op there.
      let budgetRefusal: string | null;
      try {
        budgetRefusal = await budgetRefusalFor(budgetUsdRef.current);
      } catch (error) {
        if (briefRunRef.current !== run) return;
        setBriefState({
          status: 'failed',
          error: {
            code: 'E_LLM_BUDGET',
            message: `This month's spend could not be read, so the budget could not be checked. ${messageOf(error)}`,
            issues: [],
          },
          issues: [],
          hint: 'Settings → Providers',
        });
        return;
      }
      if (briefRunRef.current !== run) return;
      if (budgetRefusal !== null) {
        setBriefState({
          status: 'failed',
          error: { code: 'E_LLM_BUDGET', message: budgetRefusal, issues: [] },
          issues: [],
          hint: 'Raise the monthly budget in Settings, or wait until next month.',
        });
        return;
      }

      setBriefState({ status: 'generating', phase: 'prompt' });

      const result = await generateGroundedBrief({
        sourceId: sourceId ?? fileName,
        // The library title, authors and year name the paper to the model; the
        // abstract is prompt input and part of the content hash, and the
        // pipeline falls back to the detected Abstract section exactly as the
        // restore check above does.
        source: {
          title: briefPromptTitle({ overviewTitle: paper?.title ?? null, detached, fileName }),
          authors: paper?.authors,
          year: paper?.year ?? undefined,
          abstract: paper?.abstract ?? null,
        },
        docIndex,
        sections: briefSections,
        provider,
        model,
        // Every click is user-initiated: Regenerate must reach the provider even
        // when this key already has a stored row.
        force: true,
        ...(mode === undefined ? {} : { mode }),
        onPhase: (phase) => {
          if (briefRunRef.current === run) setBriefState({ status: 'generating', phase });
        },
      });

      if (briefRunRef.current !== run) return;
      if (result.status === 'failed') {
        setBriefState({
          status: 'failed',
          error: result.error,
          model: result.model,
          usage: result.usage,
          attempts: result.attempts,
          issues: result.error.issues,
        });
        return;
      }

      setBriefState({ status: 'ready', result });
      // Generation does not activate a claim: the highlight is on demand only.
      setActiveClaimId(null);
    },
    [
      detached,
      effectiveSourceId,
      mockBriefProvider,
      pdfState,
      resolveProviderNow,
      sourceId,
      sourceLookup,
      sourceOverview,
    ],
  );

  /**
   * Explicit "use the local model" choice after a key failure. It saves the
   * local preference (keeping the budget), then either generates at once or
   * opens the provider settings when the runtime or model is not ready. A save
   * failure leaves an app-authored message, never upstream text.
   */
  const handleUseLocalModel = useCallback(async () => {
    try {
      const settings = await getLlmSettings();
      await saveLlmSettings({
        provider: 'ollama',
        model: '',
        baseUrl: '',
        monthlyBudgetUsd: settings.monthlyBudgetUsd,
      });
    } catch {
      setBriefState({
        status: 'failed',
        error: {
          code: 'E_LLM_PROVIDER',
          message:
            'The local model could not be selected. Open Settings → Providers and try again.',
          issues: [],
        },
        hint: 'Settings → Providers',
      });
      return;
    }

    const model = resolvedModel('ollama', '');
    try {
      const service = await getLocalServiceStatus();
      if (service.mode === 'notInstalled' || !service.models.includes(model)) {
        navigate('/settings');
        return;
      }
    } catch {
      // Without a readable service no local run is possible; the setup card
      // explains why instead of a raw IPC message.
      navigate('/settings');
      return;
    }

    await handleGenerateBrief();
  }, [handleGenerateBrief, navigate]);

  const handleRegenerateSection = useCallback(
    async (sectionId: string) => {
      if (detached) return;
      if (briefState.status !== 'ready') return;
      // An outdated brief keeps the text and prompt family it was stored with;
      // a current section must not be merged into it. The pane offers a whole
      // regenerate instead.
      if (briefState.outdated === true) return;
      if (pdfState.status !== 'ready' || pdfState.docIndex === null) return;
      const section =
        pdfState.briefSections.find((candidate) => candidate.id === sectionId) ??
        // A brief stored before back matter was filtered can still carry a
        // References or appendix section. Regenerating it reads the detected
        // section directly instead of losing the row.
        (() => {
          if (pdfState.extraction === null) return undefined;
          const legacy = pdfState.sections.find((candidate) => candidate.id === sectionId);
          return legacy === undefined
            ? undefined
            : briefPromptSectionFor(pdfState.extraction.docText, legacy);
        })();
      if (section === undefined) return;

      const { docIndex, fileName } = pdfState;
      const existing = briefState.result;
      const run = briefRunRef.current + 1;
      briefRunRef.current = run;
      setRegeneratingSectionId(sectionId);
      setRegenerateFailure(null);

      const resolution = await resolveProviderNow();
      if (briefRunRef.current !== run) return;
      setBriefResolution(resolution);

      if (resolution.kind === 'unavailable') {
        // Keep the ready brief: one section must not be replaced by a mock.
        setRegeneratingSectionId(null);
        setRegenerateFailure({ code: resolution.code, reason: resolution.reason });
        return;
      }

      const provider = resolution.kind === 'mock' ? mockBriefProvider() : resolution.provider;
      const model = resolution.kind === 'mock' ? 'mock' : resolution.model;

      // Regeneration keeps the brief's cache identity, so a different model
      // would mix two providers inside one brief.
      if (existing.model.length > 0 && existing.model !== model) {
        setRegeneratingSectionId(null);
        setRegenerateFailure({
          code: 'E_LLM_PROVIDER',
          reason: `This brief was generated with ${existing.model}; finish or regenerate it before switching models.`,
        });
        return;
      }

      let budgetRefusal: string | null;
      try {
        budgetRefusal = await budgetRefusalFor(budgetUsdRef.current);
      } catch (error) {
        if (briefRunRef.current !== run) return;
        setRegeneratingSectionId(null);
        setRegenerateFailure({
          code: 'E_LLM_BUDGET',
          reason: `This month's spend could not be read, so the budget could not be checked. ${messageOf(error)}`,
        });
        return;
      }
      if (briefRunRef.current !== run) return;
      if (budgetRefusal !== null) {
        setRegeneratingSectionId(null);
        setRegenerateFailure({ code: 'E_LLM_BUDGET', reason: budgetRefusal });
        return;
      }

      const result = await regenerateBriefSection({
        existing,
        section,
        // The full set, so the abstract fallback matches the first run even
        // though only one section is regenerated.
        sections: pdfState.briefSections,
        docIndex,
        provider,
        sourceId: sourceId ?? fileName,
        // Same prompt source as a full generation, so the abstract (and the
        // tag text it grounds) does not change under regeneration.
        source: {
          title: briefPromptTitle({ overviewTitle: paperTitle, detached, fileName }),
          authors: paperAuthors,
          year: paperYear,
          abstract: paperAbstract,
        },
      });

      if (briefRunRef.current !== run) return;
      setRegeneratingSectionId(null);

      if (result.status === 'failed') {
        setBriefState({
          status: 'failed',
          error: result.error,
          model: result.model,
          usage: result.usage,
          attempts: result.attempts,
          issues: result.error.issues,
        });
        return;
      }

      setBriefState({ status: 'ready', result });
      // A section regeneration changes the claim list, so nothing stays
      // highlighted afterwards, exactly as after a full generation (UX 7).
      setActiveClaimId(null);
    },
    [
      briefState,
      detached,
      mockBriefProvider,
      paperAbstract,
      paperAuthors,
      paperTitle,
      paperYear,
      pdfState,
      resolveProviderNow,
      sourceId,
    ],
  );

  /**
   * Highlights one claim and centres its quote. Every anchor of the claim is
   * painted; the jump itself uses the union of the first anchor's rects, so a
   * multi-line quote centres as one block (UX section 7).
   */
  const jumpToClaim = useCallback(
    (claimId: string) => {
      setActiveClaimId(claimId);

      // A floating brief would cover the passage on a narrow window, so the
      // jump closes it; Back to brief (and `b`) reopen it. The keep flag stops
      // that close from dismissing the highlight it was made to reveal.
      if (briefOpen && !auxiliaryPanesInline(shellMode)) {
        keepHighlightOnBriefCloseRef.current = true;
        setBriefOpen(false);
      }

      if (briefState.status !== 'ready') return;

      const index = briefClaims.findIndex((claim) => claim.id === claimId);
      if (index === -1) return;

      const viewer = viewerRef.current;
      if (viewer === null) return;

      const [anchor] = anchorsForClaim(briefState.result.anchors, claimId);
      const rects = anchor?.rects ?? [];
      if (anchor === undefined || anchor.page === null || rects.length === 0) {
        savedJumpRef.current = null;
        setJumpReturnVisible(false);
        setPulseKey((key) => key + 1);
        setAnnouncement(announcementFor(index, { page: null }));
        return;
      }

      const top = Math.min(...rects.map((rect) => rect.y));
      const bottom = Math.max(...rects.map((rect) => rect.y + rect.h));
      const metrics = viewer.getJumpMetrics(anchor.page);
      savedJumpRef.current = { scrollTop: viewer.getScrollTop(), claimId };
      setJumpReturnVisible(true);
      viewer.setScrollTop(
        jumpScrollTarget({
          rectTopOnPage: (top + bottom) / 2,
          pageTop: metrics.pageTop,
          scale: metrics.scale,
          viewportHeight: metrics.viewportHeight,
        }),
      );
      setPulseKey((key) => key + 1);
      setAnnouncement(announcementFor(index, { page: anchor.page }));
    },
    [briefClaims, briefOpen, briefState, shellMode],
  );

  /**
   * A claim row is a toggle: activating it highlights and jumps, activating the
   * already active claim clears the highlight without moving the document.
   */
  const handleClaimActivate = useCallback(
    (claimId: string) => {
      if (claimId === activeClaimId) {
        clearEvidenceHighlight();
        return;
      }
      jumpToClaim(claimId);
    },
    [activeClaimId, clearEvidenceHighlight, jumpToClaim],
  );

  /**
   * "Back to brief" after a claim jump: restore the saved offset, reopen the
   * brief when it was closed, and put focus on its heading. The highlight goes
   * with it, since its claim is what the pane shows.
   */
  const handleBackToBriefJump = useCallback(() => {
    lastAuxPaneOpened.current = 'brief';
    const fitted = fitAuxiliaryPanes({ brief: true, notes: notesOpen }, auxiliaryFitInput, 'brief');
    setBriefOpen(fitted.brief);
    setNotesOpen(fitted.notes);
    clearEvidenceHighlight({ restoreScroll: true });

    window.requestAnimationFrame(() => {
      briefPaneRef.current?.querySelector<HTMLElement>('[data-brief-focus]')?.focus({
        preventScroll: true,
      });
    });
  }, [auxiliaryFitInput, clearEvidenceHighlight, notesOpen]);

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
        persistReadingStatus(next, false);
      }
    }, 1000);

    return () => window.clearInterval(timer);
  }, [pdfState, persistReadingStatus]);

  const handleManualStatus = useCallback(
    (next: ReadingStatus) => {
      manualStatusSourceRef.current = effectiveSourceId;
      readingStatusRef.current = next;
      setReadingStatus(next);
      persistReadingStatus(next, true);
    },
    [effectiveSourceId, persistReadingStatus],
  );

  /* --------------------------------------------------------- section rail */

  const railSections = useMemo(
    () =>
      pdfState.status === 'ready'
        ? buildRailSections(pdfState.sections)
        : documentView === 'stub'
          ? STUB_RAIL
          : [],
    [documentView, pdfState],
  );

  /** Detected heading per section id, so the brief labels sections by title. */
  const sectionTitles = useMemo<Readonly<Record<string, string>>>(() => {
    if (pdfState.status !== 'ready') return {};
    const titles: Record<string, string> = {};
    for (const section of pdfState.sections) titles[section.id] = section.title;
    return titles;
  }, [pdfState]);

  const annotationCounts = useMemo(
    () => annotationCountsBySection(railSections, annotations),
    [annotations, railSections],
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
    pdfState.status === 'ready'
      ? currentSectionId(railSections, pdfPage)
      : documentView === 'stub'
        ? stubSectionId
        : null;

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

  /**
   * The widths the body can afford right now. The stored values stay in
   * `paneState`: a narrow window shrinks the panes for this layout only, and
   * growing the window again brings the user's choice back. Only inline panes
   * count against the document: in `narrow`/`tight` the brief and notes float
   * over the document, so they must not starve it.
   */
  const budget = readerBudget(shellMode, {
    widths: paneState,
    briefOpen,
    notesOpen,
    railCollapsed: paneState.railCollapsed,
  });
  const fittedPanes = fitPaneWidths(
    budget.inline,
    bodyWidth - budget.handles * PANE_HANDLE_WIDTH,
    documentMinWidth(shellMode),
  );
  const auxInline = auxiliaryPanesInline(shellMode);

  const annotationsFlyoutOpen = shellMode !== 'full' && annotationsOpen;

  const handleRailChange = useCallback((value: number) => {
    setPaneState((previous) => ({
      ...previous,
      rail: clampPaneWidth(value, RAIL_WIDTH.min, RAIL_WIDTH.max),
    }));
  }, []);

  const handleRailCommit = useCallback((value: number) => {
    setPaneState((previous) => {
      const next = {
        ...previous,
        rail: clampPaneWidth(value, RAIL_WIDTH.min, RAIL_WIDTH.max),
      };
      writePaneState(next);
      return next;
    });
  }, []);

  const handleBriefChange = useCallback((value: number) => {
    setPaneState((previous) => ({
      ...previous,
      brief: clampPaneWidth(value, BRIEF_WIDTH.min, BRIEF_WIDTH.max),
    }));
  }, []);

  const handleBriefCommit = useCallback((value: number) => {
    setPaneState((previous) => {
      const next = {
        ...previous,
        brief: clampPaneWidth(value, BRIEF_WIDTH.min, BRIEF_WIDTH.max),
      };
      writePaneState(next);
      return next;
    });
  }, []);

  const handleNotesChange = useCallback((value: number) => {
    setPaneState((previous) => ({
      ...previous,
      notes: clampPaneWidth(value, NOTES_WIDTH.min, NOTES_WIDTH.max),
    }));
  }, []);

  const handleNotesCommit = useCallback((value: number) => {
    setPaneState((previous) => {
      const next = {
        ...previous,
        notes: clampPaneWidth(value, NOTES_WIDTH.min, NOTES_WIDTH.max),
      };
      writePaneState(next);
      return next;
    });
  }, []);

  /**
   * The rail split's handles. Dragging and the keyboard update the transient
   * height on every step, like the pane widths; only release and keyboard
   * commits write storage.
   */
  const handleRailSplitChange = useCallback((value: number) => {
    setRailSplitHeight(value);
  }, []);

  const handleRailSplitCommit = useCallback((value: number) => {
    setRailSplitHeight(value);
    writeRailSplit(value);
  }, []);

  /**
   * The brief's grounding split. Same contract as the rail split: dragging and
   * the keyboard update the transient height, only the commit writes storage.
   */
  const handleBriefSplitChange = useCallback((value: number) => {
    setBriefSplitHeight(value);
  }, []);

  const handleBriefSplitCommit = useCallback((value: number) => {
    setBriefSplitHeight(value);
    writeBriefSplit(value);
  }, []);

  /* -------------------------------------------------------------- keyboard */

  /**
   * True when the stub document is on screen and a sentence is highlighted.
   * The stub has no PDF scroll geometry, so its highlight lives in `activeId`
   * rather than the evidence state above.
   */
  const stubHighlightVisible = pdfState.status !== 'ready' && activeId !== null;

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented) return;

      // Ctrl/Cmd+F opens in-document find, but never steals the key from a
      // field the user is typing in.
      if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 'f') {
        if (shouldIgnoreShortcut(event.target)) return;
        event.preventDefault();
        openFind();
        return;
      }

      if (event.ctrlKey || event.metaKey || event.altKey) return;

      // Find owns Escape while it is open, even when focus is in its input.
      if (findOpen && event.key === 'Escape') {
        event.preventDefault();
        closeFind();
        return;
      }

      /*
       * Tab reaches the selection toolbar from the document instead of tabbing
       * through every control in between. The native selection is never
       * touched, so the quote the toolbar acts on stays painted. A field keeps
       * its own Tab, a dialog or the toolbar itself owns its keys, find keeps
       * its bar, and Shift+Tab always retreats normally.
       */
      if (event.key === 'Tab' && selection !== null && !event.shiftKey) {
        if (shouldIgnoreShortcut(event.target)) return;
        if (
          event.target instanceof Element &&
          event.target.closest('[role="dialog"], .selection-toolbar') !== null
        ) {
          return;
        }
        const action = document.querySelector<HTMLElement>('.selection-toolbar .btn');
        if (action === null) return;
        event.preventDefault();
        action.focus();
        return;
      }

      if (shouldIgnoreShortcut(event.target)) return;

      if (event.key === '?') {
        event.preventDefault();
        setShortcutsOpen((open) => !open);
        return;
      }

      // The sheet is non-modal but owns Escape while it is up, so closing it
      // never also closes a pane behind it.
      if (event.key === 'Escape' && shortcutsOpen) {
        event.preventDefault();
        setShortcutsOpen(false);
        return;
      }

      if (event.key === 'Escape' && selection !== null) {
        event.preventDefault();
        dismissSelection();
        return;
      }

      // A selected highlight is cleared before the flyout it lives in closes:
      // the first Escape drops the outline and editor, the second closes the
      // panel. A field keeps its own Escape first (the guard below returns).
      if (event.key === 'Escape' && selectedAnnotationId !== null) {
        event.preventDefault();
        handleDeselectAnnotation();
        return;
      }

      if (event.key === 'Escape' && annotationsFlyoutOpen) {
        event.preventDefault();
        closeAnnotations();
        return;
      }

      if (event.key === 'Escape') {
        // One Escape with a live evidence highlight clears it. The scroll is
        // restored only while the saved jump is still valid (no manual scroll,
        // selection, annotation or pane change since); otherwise it stays put.
        if (activeClaimId !== null || focusHighlightAnchor !== null || stubHighlightVisible) {
          event.preventDefault();
          setActiveId(null);
          setStubFocus(null);
          clearEvidenceHighlight({ restoreScroll: savedJumpRef.current !== null });
          return;
        }
        if (briefOpen) {
          event.preventDefault();
          setBriefOpen(false);
          return;
        }
        if (notesOpen) {
          event.preventDefault();
          closeNotes();
          return;
        }
      }

      // Focus the shell's search box; the shell owns the input and the focus.
      if (event.key === '/') {
        event.preventDefault();
        requestSearchFocus();
        return;
      }

      if (event.key === 'b') {
        event.preventDefault();
        handleToggleBrief();
        return;
      }

      if (event.key === 'm') {
        event.preventDefault();
        handleToggleNotes();
        return;
      }

      if (event.key === 'n') {
        event.preventDefault();
        openNoteComposer();
        return;
      }

      // A real PDF's claims live in the brief pane, so `j`/`k` walk the same
      // ordered claim list the pane prints and the highlight follows the id.
      if (pdfState.status === 'ready') {
        if (event.key === 'j' || event.key === 'k') {
          if (briefClaims.length === 0) return;
          event.preventDefault();
          const current = briefClaims.findIndex((claim) => claim.id === activeClaimId);
          const next = briefClaims[claimStep(current, event.key, briefClaims.length)];
          if (next === undefined || next.id === activeClaimId) return;
          claimRowScrollRef.current = true;
          setActiveClaimId(next.id);
          return;
        }

        if (event.key === 'Enter') {
          // A focused button or link already handles Enter itself; the window
          // handler must not fire it a second time.
          if (isInteractiveTarget(event.target)) return;
          if (activeClaimId === null) return;
          event.preventDefault();
          jumpToClaim(activeClaimId);
          return;
        }

        return;
      }

      if (event.key === 'j' || event.key === 'k') {
        if (entries.length === 0) return;
        event.preventDefault();
        // Activating a claim outranks an open cited-passage highlight.
        setStubFocus(null);
        setActiveId((previous) => {
          const index = entries.findIndex((entry) => entry.claim.id === previous);
          const nextClaimIndex = claimStep(index, event.key === 'j' ? 'j' : 'k', entries.length);
          return entries[nextClaimIndex]?.claim.id ?? previous;
        });
        return;
      }

      if (event.key === 'Enter') {
        // Let a focused row or link handle Enter itself.
        if (isInteractiveTarget(event.target)) return;
        if (activeId === null) return;
        event.preventDefault();
        const highlighted = document.querySelector<HTMLElement>('[data-claim-highlight="true"]');
        highlighted?.scrollIntoView({
          block: 'center',
          behavior: prefersReducedMotion() ? 'auto' : 'smooth',
        });
        return;
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    activeClaimId,
    activeId,
    annotationsFlyoutOpen,
    briefClaims,
    briefOpen,
    clearEvidenceHighlight,
    closeAnnotations,
    closeNotes,
    closeFind,
    dismissSelection,
    entries,
    findOpen,
    focusHighlightAnchor,
    handleToggleBrief,
    handleToggleNotes,
    handleDeselectAnnotation,
    jumpToClaim,
    notesOpen,
    openFind,
    openNoteComposer,
    pdfState.status,
    selectedAnnotationId,
    selection,
    shortcutsOpen,
    stubHighlightVisible,
  ]);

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

  /*
   * The rail split. The stored height is the user's choice; the clamped height
   * is what this rail can afford, recomputed on every render so a shrinking
   * window never pushes the section list under its floor.
   */
  const annotationsRange = annotationsHeightRange(railInnerHeight);
  const annotationsHeight = clampAnnotationsHeight(railSplitHeight, railInnerHeight);

  /*
   * The brief's split. The grounding block sits under the fixed head and above
   * the claims region's remainder; the height it is given here is the clamped
   * one, so a shrinking window never pushes either region under its minimum.
   */
  const groundingRange = groundingHeightRange(briefInnerHeight);
  const groundingHeight = clampGroundingHeight(briefSplitHeight, briefInnerHeight);

  /*
   * The effective widths the body can afford. `--reader-doc-min` is the floor
   * the document keeps (the fitted document width follows from the pane
   * widths); the stored widths in `paneState` are what the handles edit and
   * what persistence holds.
   */
  const readerStyle = {
    '--reader-rail-width': `${fittedPanes.rail}px`,
    '--reader-brief-width': `${auxInline ? fittedPanes.brief : budget.overlay.brief}px`,
    '--reader-notes-width': `${auxInline ? fittedPanes.notes : budget.overlay.notes}px`,
    '--reader-doc-min': `${documentMinWidth(shellMode)}px`,
    '--brief-grounding-height': `${groundingHeight}px`,
  } as CSSProperties;

  /**
   * Whether both auxiliary panes could share the body now. It reads the same
   * fit that lays them out, not a fixed window width; the class it drives only
   * hides a second column while both are open, so a lone pane is untouched.
   */
  const bothAuxiliaryPanesFit = fitAuxiliaryPanes(
    { brief: true, notes: true },
    auxiliaryFitInput,
    lastAuxPaneOpened.current,
  );
  const singleAux = !(bothAuxiliaryPanesFit.brief && bothAuxiliaryPanesFit.notes);

  const annotationInspector = (
    <AnnotationInspector
      annotations={annotations}
      hasDocument={documentView === 'stub' || documentView === 'pdf'}
      selectedId={selectedAnnotationId}
      filterColor={annotationFilter}
      loading={annotationsLoading}
      error={annotationError}
      variant={annotationsFlyoutOpen ? 'flyout' : 'inline'}
      inlineHeight={annotationsHeight}
      onFilterColor={setAnnotationFilter}
      onSelect={handleAnnotationSelect}
      onDeselect={handleDeselectAnnotation}
      onUpdate={handleUpdateAnnotation}
      onDelete={handleDeleteAnnotation}
      onLocateManually={handleLocateManually}
    />
  );

  const fallbackTitle =
    sourceId === undefined
      ? sampleArticle.title
      : sourceLookup === 'missing'
        ? 'Paper not found'
        : sourceLookup === 'failed'
          ? 'Paper unavailable'
          : 'Loading paper…';
  const title =
    pdfState.status === 'ready' ? pdfState.fileName : (sourceOverview?.title ?? fallbackTitle);

  return (
    <div
      className={[
        'reader',
        briefOpen ? 'reader--brief-open' : 'reader--brief-closed',
        notesOpen ? 'reader--notes-open' : '',
        singleAux ? 'reader--single-aux' : '',
        paneState.railCollapsed ? 'reader--rail-collapsed' : '',
      ]
        .filter((name) => name.length > 0)
        .join(' ')}
    >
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
        <div className="toolbar-group reader-toolbar__panes" role="group" aria-label="Reader panes">
          <button
            type="button"
            className="btn btn--ghost btn--sm"
            aria-expanded={!paneState.railCollapsed}
            aria-controls="reader-rail"
            onClick={handleToggleRail}
          >
            Sections
          </button>
          <button
            type="button"
            className="btn btn--ghost btn--sm"
            aria-expanded={briefOpen}
            aria-controls="reader-brief"
            onClick={handleToggleBrief}
          >
            Brief
          </button>
          <button
            type="button"
            className="btn btn--ghost btn--sm"
            ref={notesToggleRef}
            aria-expanded={notesOpen}
            aria-controls="reader-notes"
            onClick={handleToggleNotes}
          >
            Notes
          </button>
          {shellMode === 'full' ? null : (
            <button
              type="button"
              className="btn btn--ghost btn--sm"
              ref={annotationsToggleRef}
              aria-expanded={annotationsOpen}
              aria-controls="reader-annotations"
              onClick={handleToggleAnnotations}
            >
              Annotations
            </button>
          )}
        </div>
      </div>

      <div className="sr-only" role="status" aria-live="polite">
        {announcement}
      </div>

      <div className="reader__body" style={readerStyle} ref={bodyRef}>
        <SectionRail
          sections={railSections}
          currentId={activeSectionId}
          pageCount={
            pdfState.status === 'ready'
              ? (pdfState.extraction?.layout.pageCount ?? pdfState.doc.numPages)
              : documentView === 'stub'
                ? STUB.index.layout.pageCount
                : 0
          }
          annotationCount={annotations.length}
          annotationCounts={annotationCounts}
          annotationPanel={shellMode === 'full' ? annotationInspector : undefined}
          annotationSplit={
            shellMode === 'full'
              ? {
                  height: annotationsHeight,
                  min: annotationsRange.min,
                  max: annotationsRange.max,
                  onChange: handleRailSplitChange,
                  onCommit: handleRailSplitCommit,
                }
              : undefined
          }
          railRef={railRef}
          glyph={shellMode !== 'full'}
          collapsed={paneState.railCollapsed}
          readingStatus={readingStatus}
          backlinkCount={backlinkRows.length}
          backlinksFailed={backlinksFailed}
          onSelect={handleSectionSelect}
          onRetryBacklinks={retryBacklinks}
          onOpenBacklinks={() =>
            navigate(
              backlinkRows[0] === undefined
                ? '/notes'
                : `/notes?note=${encodeURIComponent(backlinkRows[0].noteId)}`,
            )
          }
        />

        {paneState.railCollapsed ? null : (
          <ResizeHandle
            className="resize-handle--rail"
            value={paneState.rail}
            min={RAIL_WIDTH.min}
            max={RAIL_WIDTH.max}
            label="Resize section rail"
            onChange={handleRailChange}
            onCommit={handleRailCommit}
          />
        )}

        <section
          id="reader-brief"
          className="brief reader-brief"
          aria-label="Brief"
          ref={briefPaneRef}
          style={documentView === 'stub' ? stubHeadSplit.style : undefined}
        >
          {documentView === 'stub' ? (
            <>
              <div className="brief__head">
                <div className="brief__head-row">
                  <h2 className="pane-title">Brief</h2>
                  <span className="brief__count">
                    <span className="meta-line">
                      <span>{entries.length} claims</span>
                      <span>{grounded} grounded</span>
                    </span>
                  </span>
                </div>
                <p className="tldr">
                  Mock brief. Every claim carries a verbatim quote from the document, so it can be
                  anchored and highlighted without a model.
                </p>
              </div>

              <ResizeHandle
                orientation="horizontal"
                // The value is the head's height, the pane above the handle.
                valueSide="above"
                className="resize-handle--brief-head"
                label="Resize brief summary"
                value={stubHeadSplit.value}
                min={stubHeadSplit.min}
                max={stubHeadSplit.max}
                onChange={stubHeadSplit.onChange}
                onCommit={stubHeadSplit.onCommit}
              />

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
                          onClick={() => {
                            // A claim row is a toggle; the cited passage never
                            // outranks an activated claim.
                            setStubFocus(null);
                            setActiveId((previous) =>
                              previous === entry.claim.id ? null : entry.claim.id,
                            );
                          }}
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

                <div className="brief-empty">
                  <h2 className="reader-empty-brief__title">No brief for this demo</h2>
                  <p className="grounding__hint">
                    The stub page keeps its offline demo brief. Open a PDF to generate a grounded
                    brief from its detected sections.
                  </p>
                  <button
                    type="button"
                    className="btn btn--primary"
                    disabled
                    title={STUB_GENERATE_REASON ?? undefined}
                  >
                    Generate brief
                  </button>
                  <p className="field__hint">{STUB_GENERATE_REASON}</p>
                </div>
              </div>

              {/*
                The stub brief shows the selected claim's quote under the claims
                list. It has its own scroll and a drag handle, so the claims stay
                reachable when the grounding block takes a tall share.
              */}
              <ResizeHandle
                orientation="horizontal"
                className="resize-handle--brief-split"
                value={groundingHeight}
                min={groundingRange.min}
                max={groundingRange.max}
                label="Resize grounding"
                onChange={handleBriefSplitChange}
                onCommit={handleBriefSplitCommit}
              />

              <div className="brief__grounding">
                <div className="brief__head-row">
                  <h2 className="pane-title">Grounding</h2>
                  <span className="brief__count">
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
                      Claim [{activeEntry.number}], {activeEntry.claim.kind}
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
                          <span className="mono" style={{ fontSize: 10, color: 'var(--muted-2)' }}>
                            chars {activeResolved.charStart} to {activeResolved.charEnd}
                          </span>
                        </p>
                        <p className="grounding__hint" style={{ marginTop: 8, fontSize: 11 }}>
                          The highlight is produced by resolving the quote against the document, not
                          by a hard-coded mapping.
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
                        “{truncateWords(annotation.anchor?.quote ?? '', 18)}”
                      </p>
                      <p className="annotation__comment">{annotation.bodyMd ?? ''}</p>
                      <p className="annotation__meta">
                        <span className="meta-line">
                          <span>p. {annotation.page}</span>
                          <span>{annotation.anchor?.method ?? 'orphan'}</span>
                          <span>{Math.round((annotation.anchor?.confidence ?? 0) * 100)}%</span>
                        </span>
                      </p>
                    </div>
                  ))}
                </div>
              </div>
            </>
          ) : pdfState.status === 'ready' ? (
            <>
              <div className="brief-status">
                <div className="brief-status__row">
                  <ReadingStatusChip status={readingStatus} onChange={handleManualStatus} />
                  <span className="brief__count">
                    {pdfState.extraction?.layout.pageCount ?? pdfState.doc.numPages} pages,{' '}
                    {pdfState.sections.length} sections
                  </span>
                </div>
                {pdfState.extractionError !== null ? (
                  <p className="reader-pane-state--error field__hint brief-status__error">
                    Text extraction failed: {pdfState.extractionError}
                  </p>
                ) : null}
                {density !== null &&
                pdfState.extraction !== null &&
                isLikelyScanned(density) &&
                shouldShowScannedBanner({ extraction: pdfState.extraction, thinPages }) ? (
                  <div className="brief-status__ocr">
                    <p className="field__hint brief-status__error">
                      <strong>E_PDF_NO_TEXT</strong>, Likely scanned: this PDF has{' '}
                      {density.totalChars} characters over {density.pages} pages, under the{' '}
                      {density.threshold} characters per page this build needs. {SCANNED_TEXT_HINT}
                    </p>
                    {ocr.state.status === 'running' ? (
                      <>
                        <p className="field__hint" role="status">
                          {ocrAnnouncement(ocr.state)}
                        </p>
                        <progress
                          max={100}
                          value={ocrPercent(ocr.state)}
                          aria-label="Text recognition progress"
                        />
                        <button type="button" className="btn btn--sm" onClick={ocr.cancel}>
                          {OCR_CANCEL_LABEL}
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        className="btn btn--sm btn--primary"
                        disabled={
                          !canRecognise({
                            state: ocr.state,
                            hasBytes: pdfBytesRef.current !== null,
                            thinPages: thinPages.length,
                          })
                        }
                        title={ocrDisabledReason ?? undefined}
                        onClick={ocr.start}
                      >
                        {ocrActionLabel(ocr.state)}
                      </button>
                    )}
                    {ocr.state.status !== 'running' && ocrDisabledReason !== null ? (
                      <p className="field__hint">{ocrDisabledReason}</p>
                    ) : null}
                  </div>
                ) : null}
                {ocr.state.status === 'done' ? (
                  <p className="field__hint">{ocrNote(ocr.state.recognised, ocr.state.total)}</p>
                ) : null}
                {ocrReanchor !== null ? (
                  <p className="field__hint" role="status">
                    {ocrReanchorNotice(ocrReanchor)}
                  </p>
                ) : null}
                {ocr.state.status === 'cancelled' || ocr.state.status === 'failed' ? (
                  <p className="field__hint" role="status">
                    {ocrAnnouncement(ocr.state)}
                  </p>
                ) : null}
                {ocr.warning !== null ? <p className="field__hint">{ocr.warning}</p> : null}
                {ocrBriefStale ? (
                  <p className="field__hint">
                    The text changed after recognition, so the saved brief may need regenerating.
                  </p>
                ) : null}
              </div>

              <BriefPane
                state={briefPaneState}
                modelLabel={providerChipLabel(briefResolution)}
                activeClaimId={activeClaimId}
                regeneratingSectionId={regeneratingSectionId}
                providerResolving={briefResolution === null}
                {...(briefProviderInfo === null ? {} : { provider: briefProviderInfo })}
                {...(briefProviderIssue === null ? {} : { providerIssue: briefProviderIssue })}
                {...(regenerateFailure === null ? {} : { regenerateFailure })}
                paperDetailsChanged={paperDetailsChanged}
                briefOutdated={briefOutdated}
                backMatterExcluded={backMatterExcluded}
                sectionTitles={sectionTitles}
                sourceId={detached ? undefined : effectiveSourceId}
                onGenerate={() => void handleGenerateBrief()}
                onGeneratePerSection={() => void handleGenerateBrief('per-section')}
                onUseLocalModel={() => void handleUseLocalModel()}
                onClaimActivate={handleClaimActivate}
                onRegenerateSection={(sectionId) => void handleRegenerateSection(sectionId)}
              />
            </>
          ) : documentView === 'missing' ? (
            <>
              <div className="brief__head">
                <div className="brief__head-row">
                  <h2 className="pane-title">Brief</h2>
                </div>
                <p className="tldr">This paper is not in the library.</p>
              </div>
              <div className="brief__scroll">
                <div className="reader-pane-state">
                  <p>No paper metadata was found for this link, so there is nothing to read.</p>
                  <p className="field__hint">Open a paper from the Library to see its brief.</p>
                </div>
              </div>
            </>
          ) : documentView === 'unavailable' ? (
            <>
              <div className="brief__head">
                <div className="brief__head-row">
                  <h2 className="pane-title">Brief</h2>
                </div>
                <p className="tldr">Paper unavailable.</p>
              </div>
              <div className="brief__scroll">
                <div className="reader-pane-state" role="alert">
                  <p>The library could not be read, so this paper cannot be opened.</p>
                  <p className="field__hint">Reload the reader or try again from the Library.</p>
                </div>
              </div>
            </>
          ) : (
            <>
              <div className="brief__head">
                <div className="brief__head-row">
                  <h2 className="pane-title" tabIndex={-1} data-brief-focus>
                    Brief
                  </h2>
                  <ReadingStatusChip status={readingStatus} onChange={handleManualStatus} />
                </div>
                <p className="tldr">
                  {pdfState.status === 'error'
                    ? 'No brief until the document opens.'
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

                {/*
                  A load failure is reported once, in the document pane, which
                  owns the Open PDF action. The brief pane stays neutral so the
                  same code and message do not appear twice on one screen.
                */}
              </div>
            </>
          )}
        </section>

        <ResizeHandle
          className="resize-handle--brief"
          value={paneState.brief}
          min={BRIEF_WIDTH.min}
          max={BRIEF_WIDTH.max}
          label="Resize brief"
          onChange={handleBriefChange}
          onCommit={handleBriefCommit}
        />

        <section className="reader-doc" aria-label="Document">
          {detached ? (
            <div
              className="library-notice"
              role="status"
              style={{
                margin: '8px 12px 0',
                display: 'flex',
                flexWrap: 'wrap',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 8,
              }}
            >
              <span>
                <strong>{DETACHED_TITLE}</strong> {DETACHED_NOTICE}
              </span>
              <Link className="btn btn--sm" to="/">
                Open Library
              </Link>
            </div>
          ) : null}
          {selection === null ? null : (
            <SelectionToolbar
              rect={selection.rect}
              busy={selectionBusy}
              error={selectionError}
              disabledReason={detached ? DETACHED_ANNOTATION_REASON : null}
              cite={{
                loading: citeLoading,
                notes: citeNotes,
                saving: citeSaving,
                error: citeError,
                saved: citeSaved,
                blockedReason: citeBlockedReason,
                onConfirm: (choice) => void handleCiteConfirm(choice),
              }}
              onCiteOpen={handleCiteOpen}
              onHighlight={(color) => void handleCreateAnnotation(color, 'highlight')}
              onNote={(body) => void handleCreateAnnotation('yellow', 'note', body)}
              onDismiss={dismissSelection}
            />
          )}
          {focusRefId !== null &&
          (focusLoading || (focusRef?.anchor != null && documentView === 'loading')) ? (
            <div className="library-notice" role="status" style={{ margin: '8px 12px 0' }}>
              <strong>Opening the cited passage…</strong>
            </div>
          ) : null}
          {focusRefId !== null && focusRef !== null && focusRef.anchor === null ? (
            <div className="library-notice" role="status" style={{ margin: '8px 12px 0' }}>
              <strong>No anchor yet.</strong>{' '}
              {`“${focusRef.quote ?? focusRef.locator ?? 'Citation'}” (${focusRef.citeKey}) was saved without a selected passage, so there is nothing to highlight. Cite it again from the reader to add the passage anchor.`}
            </div>
          ) : null}
          {focusRefId !== null && !focusLoading && focusRef === null && noteRefError === null ? (
            <div className="library-notice" role="status" style={{ margin: '8px 12px 0' }}>
              <strong>This citation could not be opened.</strong> The reference may have been
              removed from its note.
            </div>
          ) : null}
          {noteRefError !== null ? (
            <div className="library-notice" role="alert" style={{ margin: '8px 12px 0' }}>
              {noteRefError}
            </div>
          ) : null}
          {jumpReturnVisible ? (
            <div
              className="library-notice reader-jump-return"
              role="status"
              style={{
                margin: '8px 12px 0',
                display: 'flex',
                flexWrap: 'wrap',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 8,
              }}
            >
              <span>Jumped to the highlighted passage.</span>
              <span className="form-row">
                <button type="button" className="btn btn--sm" onClick={handleBackToBriefJump}>
                  Back to brief
                </button>
                <button
                  type="button"
                  className="btn btn--ghost btn--sm"
                  onClick={() => clearEvidenceHighlight()}
                >
                  Dismiss highlight
                </button>
              </span>
            </div>
          ) : null}
          {pdfState.status === 'ready' ? (
            <PdfViewer
              key={`pdf-${pdfEpoch}`}
              ref={viewerRef}
              doc={pdfState.doc}
              pageSizes={pageSizes}
              extraction={pdfState.extraction}
              anchor={highlightAnchor}
              annotations={annotationPaints}
              selectedAnnotationId={selectedAnnotationId}
              onSelectAnnotation={handleHighlightSelect}
              onTextSelected={handleTextSelected}
              onUserScroll={dropSavedJump}
              pulseKey={pulseKey > 0 ? pulseKey : undefined}
              initialPage={initialPage}
              memoryKey={`researchSpace.reader.scroll.${sourceId ?? pdfState.fileName}`}
              status={statusText}
              find={findBar}
              findHighlights={findHighlights}
              onOpenFile={handleOpenFile}
              onPageChange={handlePdfPageChange}
            />
          ) : (
            <>
              <PdfToolbar
                page={1}
                pageCount={documentView === 'stub' ? 1 : 0}
                scale={1}
                disabled
                status={statusText}
                find={findBar}
                onOpenFile={handleOpenFile}
              />
              {documentView === 'stub' ? (
                <div
                  className="doc reader-doc__scroll"
                  ref={stubScrollRef}
                  tabIndex={0}
                  aria-label="Stub document text"
                  onScroll={handleStubScroll}
                  onKeyDown={handleDocumentKeyDown}
                  onMouseUp={handleStubSelection}
                  onKeyUp={handleStubSelection}
                >
                  <article className="doc__page">
                    <h1 className="doc__title">{sampleArticle.title}</h1>
                    <p className="doc__byline">
                      <span className="meta-line">
                        {sampleArticle.authors.map((author) => (
                          <span key={author}>{author}</span>
                        ))}
                      </span>
                    </p>
                    <p className="doc__venue">
                      {sampleArticle.venue}, {sampleArticle.year}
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
                          const isCited =
                            stubFocus !== null &&
                            range !== undefined &&
                            stubFocus.start < range.end &&
                            stubFocus.end > range.start;
                          const isFound =
                            range !== undefined && findSentenceMarks.all.has(range.start);
                          const isCurrentFind =
                            range !== undefined && findSentenceMarks.current.has(range.start);
                          const annotationMarks =
                            range === undefined ? [] : (stubAnnotationMarks.get(range.start) ?? []);
                          const shownMark =
                            annotationMarks.find((mark) => mark.selected) ??
                            annotationMarks[annotationMarks.length - 1];
                          return (
                            <span
                              key={`${paragraph.id}-${index}`}
                              className={[
                                'doc__sentence',
                                annotationMarks.length > 0 ? 'doc__sentence--annotated' : '',
                                shownMark?.selected === true
                                  ? 'doc__sentence--annotated-selected'
                                  : '',
                                isActive ? 'doc__sentence--active' : '',
                                isCited ? 'doc__sentence--focus' : '',
                                isFound ? 'doc__sentence--find' : '',
                                isCurrentFind ? 'doc__sentence--find-current' : '',
                              ]
                                .filter((name) => name.length > 0)
                                .join(' ')}
                              data-claim-highlight={isActive ? 'true' : undefined}
                              data-cited-passage={isCited ? 'true' : undefined}
                              data-found={isFound ? 'true' : undefined}
                              data-stub-start={range?.start}
                              data-stub-annotation={
                                annotationMarks.length === 0
                                  ? undefined
                                  : annotationMarks.map((mark) => mark.color).join(' ')
                              }
                              style={
                                shownMark === undefined
                                  ? undefined
                                  : ({
                                      '--stub-annotation-fill': shownMark.fill,
                                      '--stub-annotation-outline': shownMark.outline,
                                    } as CSSProperties)
                              }
                              title={
                                isActive
                                  ? 'Highlighted by the active claim'
                                  : isCited
                                    ? 'Highlighted by the cited passage'
                                    : shownMark?.label
                              }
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
              ) : pdfState.status === 'error' ? (
                <div className="reader-pane-state">
                  <ReaderErrorNote
                    error={readerErrorView({ code: pdfState.code, message: pdfState.message })}
                  />
                  <p className="field__hint">
                    Choose the file from disk again, or go back to the brief.
                  </p>
                  <div className="form-row" style={{ marginTop: 8 }}>
                    <PdfOpenFileButton onOpenFile={handleOpenFile} label="Choose PDF again" />
                    <button
                      type="button"
                      className="btn btn--ghost btn--sm"
                      onClick={handleBackToBrief}
                    >
                      Back to brief
                    </button>
                  </div>
                </div>
              ) : documentView === 'missing' ? (
                <div className="reader-pane-state">
                  <p>
                    <strong>This paper is not in the library.</strong>
                  </p>
                  <p>
                    No paper metadata was found for this link, so there is no stored PDF to open.
                  </p>
                  <Link className="btn btn--sm" to="/">
                    Back to Library
                  </Link>
                </div>
              ) : documentView === 'unavailable' ? (
                <div className="reader-pane-state" role="alert">
                  <p>Paper unavailable.</p>
                  <p className="field__hint">
                    The library could not be read. Try again from the Library.
                  </p>
                </div>
              ) : (
                <div className="reader-pane-state" role="status">
                  <p>
                    {sourceLookup === 'loading' || sourceLookup === 'idle'
                      ? 'Loading paper…'
                      : 'Opening stored PDF…'}
                  </p>
                  <p className="field__hint">The stored PDF is read once per paper.</p>
                </div>
              )}
            </>
          )}
        </section>

        {notesOpen ? (
          <ResizeHandle
            className="resize-handle--notes"
            direction="left"
            value={paneState.notes}
            min={NOTES_WIDTH.min}
            max={NOTES_WIDTH.max}
            label="Resize notes margin"
            onChange={handleNotesChange}
            onCommit={handleNotesCommit}
          />
        ) : null}

        {notesOpen ? (
          <ReaderNotesPanel
            key={effectiveSourceId}
            sourceId={effectiveSourceId}
            source={clickedRefSource}
            projectId={projectId}
            onClose={closeNotes}
            onBacklinksChanged={handleBacklinksChanged}
          />
        ) : null}

        {annotationsFlyoutOpen ? (
          <div
            className="reader-annotations"
            id="reader-annotations"
            role="region"
            aria-label="Annotations"
          >
            {annotationInspector}
          </div>
        ) : null}
      </div>

      {shortcutsOpen ? <ShortcutSheet onClose={() => setShortcutsOpen(false)} /> : null}

      {pendingDelete === null ? null : (
        <div
          role="status"
          aria-live="polite"
          style={{
            position: 'fixed',
            left: '50%',
            bottom: 18,
            zIndex: 50,
            display: 'flex',
            alignItems: 'center',
            gap: 10,
            padding: '8px 12px',
            border: '1px solid var(--line-strong)',
            borderRadius: 'var(--radius-md)',
            background: 'var(--panel)',
            boxShadow: 'var(--shadow-card)',
            transform: 'translateX(-50%)',
            fontSize: 12,
          }}
        >
          <span>Annotation deleted, {Math.max(1, Math.ceil(undoRemaining / 1000))}s to undo</span>
          <button type="button" className="btn btn--ghost btn--sm" onClick={handleUndoDelete}>
            Undo
          </button>
        </div>
      )}
    </div>
  );
}

/**
 * Route entry. Without a `:sourceId` there is no paper to read, so the route
 * shows the chooser; every other id keeps the full three-pane reader.
 */
export default function ReaderPage() {
  const { sourceId } = useParams();
  return sourceId === undefined ? <ReaderSelect /> : <ReaderArticle />;
}
