import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { z } from 'zod';
import { ArrowLeftIcon, CheckIcon, QuoteIcon } from '../../components/Icons';
import { sampleArticle, sampleArticleText } from '../../db/seed';
import { buildDocIndex } from '../../lib/anchor/docIndex';
import type { NoteRefSource } from '../../lib/anchor/noteRef';
import { anchorFromSelection } from '../../lib/anchor/fromSelection';
import { resolveQuote } from '../../lib/anchor/resolve';
import type { AnchorMatch, DocIndex } from '../../lib/anchor/types';
import { anchorsForClaim } from '../../lib/brief/coverage';
import type { BriefValidationError } from '../../lib/brief/validate';
import { detectSections, type SectionNode } from '../../lib/text/sections';
import { truncateWords } from '../../lib/text/sentences';
import {
  briefContentHash,
  buildPromptSections,
  generateGroundedBrief,
  regenerateBriefSection,
  type BriefGenerationPhase,
  type BriefPipelineError,
  type GroundedBriefReady,
} from '../../services/brief/generate';
import { createBriefStore } from '../../services/brief/persistence';
import { buildMockBrief, createMockProvider } from '../../services/llm/mock';
import type { Claim, LlmProvider } from '../../services/llm/provider';
import type { BriefPromptSection } from '../../services/llm/prompts';
import { resolveBriefProvider, type BriefProviderResolution } from '../../services/llm/selection';
import type { BriefUsage } from '../../services/llm/brief';
import { backlinksForSource, getNoteRef } from '../../services/noteRefs';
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
import { extractPaper } from '../../services/pdf/extract';
import { densityFromCounts, isLikelyScanned } from '../../services/pdf/diagnostics';
import { isTauriRuntime } from '../../services/ipc';
import { getKey, getLlmSettings, subscribeLlmSettings } from '../../services/settings';
import { getSourceOverview, readSourcePdf, type SourceOverview } from '../../services/sources';
import {
  loadPdfJsHandle,
  openDocument,
  PdfRenderError,
  type PdfDocument,
} from '../../services/pdf/render';
import type { ExtractionResult } from '../../services/pdf/schema';
import { PdfToolbar } from './PdfToolbar';
import { PdfViewer, type PdfViewerHandle } from './PdfViewer';
import type { TextSelectionSnapshot } from './PageCanvas';
import {
  BriefPane,
  type BriefPaneState,
  type BriefProviderInfo,
  type BriefProviderIssue,
  type BriefRegenerateFailure,
} from './BriefPane';
import { AnnotationInspector } from './AnnotationInspector';
import {
  annotationCountsBySection,
  compareAnnotations,
  isOrphanedAnnotation,
  undoWindow,
} from './annotationModel';
import { SelectionToolbar } from './SelectionToolbar';
import { providerLabelForId } from './briefAckModel';
import { generateDisabledReason, providerChipLabel } from './briefPaneModel';
import { announcementFor, jumpScrollTarget } from './jumpTarget';
import {
  BRIEF_WIDTH,
  RAIL_WIDTH,
  clampPaneWidth,
  fitAuxiliaryPanes,
  readPaneWidths,
  writePaneWidths,
  type AuxiliaryPane,
} from './paneLayout';
import { ReadingStatusChip } from './ReadingStatusChip';
import ReaderSelect from './ReaderSelect';
import { autoReadingStatus, isReadingStatus, type ReadingStatus } from './readingStatus';
import { ResizeHandle } from './ResizeHandle';
import { SectionRail } from './SectionRail';
import { ReaderNotesPanel } from './ReaderNotesPanel';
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
  | { status: 'ready'; result: GroundedBriefReady }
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

/** Copy for a locally picked file, which has no library row to write against. */
const DETACHED_TITLE = 'This PDF is not in your library.';
const DETACHED_NOTICE = 'Annotations and briefs are disabled until you import it.';
const DETACHED_ANNOTATION_REASON =
  'Annotations are disabled because this PDF is not in your library. Import it first.';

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
  const [searchParams] = useSearchParams();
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
  const stubScrollRef = useRef<HTMLDivElement>(null);

  /* --------------------------------------------------- note refs and backlinks */

  const [backlinkRows, setBacklinkRows] = useState<BacklinkRowRecord[]>([]);
  const [backlinkToken, setBacklinkToken] = useState(0);
  const [focusRef, setFocusRef] = useState<NoteRefRecord | null>(null);
  const [noteRefError, setNoteRefError] = useState<string | null>(null);

  // The rail line is source-side: how many notes cite this paper.
  useEffect(() => {
    if (sourceId === undefined) {
      setBacklinkRows([]);
      return undefined;
    }

    let cancelled = false;
    backlinksForSource(sourceId)
      .then((rows) => {
        if (!cancelled) setBacklinkRows(rows);
      })
      .catch(() => {
        if (!cancelled) setBacklinkRows([]);
      });

    return () => {
      cancelled = true;
    };
  }, [backlinkToken, sourceId]);

  const handleBacklinksChanged = useCallback(() => {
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

  // `?focus=` is shown as an honest pending state; the row has no anchor
  // rectangles until M3-01's selection flow resolves it.
  useEffect(() => {
    if (focusRefId === null) {
      setFocusRef(null);
      return undefined;
    }

    let cancelled = false;
    getNoteRef(focusRefId)
      .then((ref) => {
        if (!cancelled) setFocusRef(ref);
      })
      .catch(() => {
        if (!cancelled) setFocusRef(null);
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
    () =>
      sourceOverview === null ? null : { id: sourceOverview.id, citeKey: sourceOverview.citeKey },
    [sourceOverview],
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
  const [annotations, setAnnotations] = useState<AnnotationRecord[]>([]);
  const [annotationsLoading, setAnnotationsLoading] = useState(false);
  const [annotationError, setAnnotationError] = useState<string | null>(null);
  const [selectedAnnotationId, setSelectedAnnotationId] = useState<string | null>(null);
  const [annotationFilter, setAnnotationFilter] = useState<AnnotationColor | 'all'>('all');
  const [selection, setSelection] = useState<TextSelectionSnapshot | null>(null);
  const [selectionBusy, setSelectionBusy] = useState(false);
  const [selectionError, setSelectionError] = useState<string | null>(null);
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

    listAnnotations(effectiveSourceId)
      .then((rows) => {
        if (cancelled) return;
        setAnnotations(rows);
        setSelectedAnnotationId(null);
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setAnnotations([]);
        setAnnotationError(messageOf(error));
      })
      .finally(() => {
        if (!cancelled) setAnnotationsLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [effectiveSourceId]);

  const handleTextSelected = useCallback((snapshot: TextSelectionSnapshot) => {
    setSelection(snapshot);
    setSelectionError(null);
  }, []);

  const handleCreateAnnotation = useCallback(
    async (color: AnnotationColor, kind: 'highlight' | 'note', body?: string) => {
      if (selection === null) return;
      // A locally picked file is not the routed paper; its quotes must never be
      // written under that paper's source id.
      if (detached) return;
      const docIndex = pdfState.status === 'ready' ? pdfState.docIndex : null;
      if (docIndex === null) {
        setSelectionError('Anchoring a selection needs the extracted text layer for this PDF.');
        return;
      }

      const resolved = anchorFromSelection(docIndex, selection.text, {
        pageHint: selection.page,
      });
      if (!resolved.ok) {
        setSelectionError(resolved.message);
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
        setAnnotations((previous) => [...previous, record].sort(compareAnnotations));
        setSelectedAnnotationId(record.id);
        setSelection(null);
        setSelectionError(null);
        window.getSelection()?.removeAllRanges();
        setAnnouncement(
          resolved.partial === true
            ? 'Highlighted the parts of the selection that matched the text layer.'
            : `Added a ${color} ${kind} on page ${record.page}.`,
        );
      } catch (error: unknown) {
        setSelectionError(messageOf(error));
      } finally {
        setSelectionBusy(false);
      }
    },
    [effectiveSourceId, pdfState, selection, detached],
  );

  const flushPendingDelete = useCallback(
    async (pending: { annotation: AnnotationRecord; deletedAt: number }) => {
      try {
        await deleteAnnotation(pending.annotation.id);
      } catch (error: unknown) {
        setAnnotationError(messageOf(error));
        setAnnotations((previous) =>
          previous.some((annotation) => annotation.id === pending.annotation.id)
            ? previous
            : [...previous, pending.annotation].sort(compareAnnotations),
        );
      }
    },
    [],
  );

  const handleDeleteAnnotation = useCallback(
    (annotation: AnnotationRecord) => {
      setAnnotations((previous) => previous.filter((row) => row.id !== annotation.id));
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
    setAnnotations((previous) =>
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
          setAnnotations((previous) =>
            previous.map((annotation) => (annotation.id === updated.id ? updated : annotation)),
          ),
        )
        .catch((error: unknown) => setAnnotationError(messageOf(error)));
    },
    [],
  );

  const handleAnnotationSelect = useCallback(
    (annotation: AnnotationRecord) => {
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
    [pdfState],
  );

  const handleLocateManually = useCallback((annotation: AnnotationRecord) => {
    setSelectedAnnotationId(annotation.id);
    setAnnouncement(
      `Annotation on page ${annotation.page} could not be located; find it on that page.`,
    );
  }, []);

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
      setAnnouncement(`Selected the annotation on page ${annotation.page}.`);
    },
    [annotations],
  );

  /* ------------------------------------------------------------ brief state */

  const [briefState, setBriefState] = useState<BriefState>({ status: 'empty' });
  const [activeClaimId, setActiveClaimId] = useState<string | null>(null);
  const [regeneratingSectionId, setRegeneratingSectionId] = useState<string | null>(null);
  /** A section regeneration that stopped before calling the provider. */
  const [regenerateFailure, setRegenerateFailure] = useState<BriefRegenerateFailure | null>(null);
  const [pulseKey, setPulseKey] = useState(0);
  const [announcement, setAnnouncement] = useState('');
  /** Scroll offset and claim to return to when Esc cancels a jump. */
  const savedJumpRef = useRef<{ scrollTop: number; claimId: string } | null>(null);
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
    setBriefState({ status: 'empty' });
    setActiveClaimId(null);
    setRegeneratingSectionId(null);
    setRegenerateFailure(null);
    setPulseKey(0);
    setAnnouncement('');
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

  const [paneWidths, setPaneWidths] = useState(readPaneWidths);
  const [briefOpen, setBriefOpen] = useState(false);

  useEffect(() => {
    const onResize = (): void => setViewportWidth(window.innerWidth);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  // A narrow window fits one auxiliary pane: a resize closes the older one,
  // while opening a pane goes through the toggles below.
  useEffect(() => {
    const fitted = fitAuxiliaryPanes(
      { brief: briefOpen, notes: notesOpen },
      viewportWidth,
      lastAuxPaneOpened.current,
    );
    if (fitted.brief !== briefOpen) setBriefOpen(fitted.brief);
    if (fitted.notes !== notesOpen) setNotesOpen(fitted.notes);
  }, [briefOpen, notesOpen, viewportWidth]);

  const handleToggleBrief = useCallback(() => {
    const open = !briefOpen;
    if (open) lastAuxPaneOpened.current = 'brief';
    const fitted = fitAuxiliaryPanes(
      { brief: open, notes: notesOpen },
      viewportWidth,
      open ? 'brief' : null,
    );
    setBriefOpen(fitted.brief);
    setNotesOpen(fitted.notes);
  }, [briefOpen, notesOpen, viewportWidth]);

  const handleToggleNotes = useCallback(() => {
    const open = !notesOpen;
    if (open) lastAuxPaneOpened.current = 'notes';
    const fitted = fitAuxiliaryPanes(
      { brief: briefOpen, notes: open },
      viewportWidth,
      open ? 'notes' : null,
    );
    setBriefOpen(fitted.brief);
    setNotesOpen(fitted.notes);
  }, [briefOpen, notesOpen, viewportWidth]);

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
  const grounded = entries.filter((entry) => entry.resolved !== null).length;

  // The first claim is active on mount; scrolling to it would push the
  // document title under the pane's top edge before the reader has looked at
  // it. Only a later pick moves the document.
  const claimScrollReady = useRef(false);

  useEffect(() => {
    if (pdfState.status !== 'idle') return;
    if (!claimScrollReady.current) {
      claimScrollReady.current = true;
      return;
    }
    const target = document.querySelector<HTMLElement>('[data-claim-highlight="true"]');
    target?.scrollIntoView({
      block: 'nearest',
      behavior: prefersReducedMotion() ? 'auto' : 'smooth',
    });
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
      setBriefState({ status: 'empty' });
      setActiveClaimId(null);
      setRegeneratingSectionId(null);
      setRegenerateFailure(null);
      setPulseKey(0);
      setAnnouncement('');

      try {
        // pdf.js may transfer the buffer to its worker while opening; keep a
        // copy for the extraction pass that follows.
        const extractionBytes = bytes.slice();
        const doc = await openDocument(bytes);
        if (loadRun !== pdfLoadRunRef.current) {
          void doc.destroy();
          return;
        }

        setPdfState({ status: 'loading', phase: 'extracting' });

        let extraction: ExtractionResult | null = null;
        let extractionError: string | null = null;
        let sections: SectionNode[] = [];
        let docIndex: DocIndex | null = null;
        let briefSections: BriefPromptSection[] = [];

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
          docIndex = index;
          briefSections = buildPromptSections(extraction.docText, sections);
        } catch (error) {
          extractionError = messageOf(error);
        }

        if (loadRun !== pdfLoadRunRef.current) {
          void doc.destroy();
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
        setReadingStatus('unread');
        readingStatusRef.current = 'unread';
        writeReadingStatus(statusKey, 'unread');

        // Restore a previously stored brief for this source. The content hash
        // keeps a brief from another version of the same file off the pane, and
        // a locally picked file has no library identity to load against.
        if (!local && extraction !== null && docIndex !== null && briefSections.length > 0) {
          try {
            const stored = await briefStore.load(sourceId ?? fileName);
            if (
              stored !== null &&
              briefRunRef.current === briefRun &&
              loadRun === pdfLoadRunRef.current
            ) {
              const contentHash = await briefContentHash(docIndex.norm, briefSections);
              if (
                briefRunRef.current === briefRun &&
                loadRun === pdfLoadRunRef.current &&
                stored.contentHash === contentHash
              ) {
                const restored: GroundedBriefReady = {
                  status: 'ready',
                  contentHash: stored.contentHash,
                  promptVersion: stored.promptVersion,
                  model: stored.model,
                  brief: stored.brief,
                  anchors: stored.anchors,
                  coverage: stored.coverage,
                  usage: stored.usage,
                  attempts: stored.attempts,
                  createdAt: stored.createdAt,
                  cached: true,
                  regeneratedSectionId: null,
                };
                setBriefState({ status: 'ready', result: restored });
                setActiveClaimId(restored.brief.sections[0]?.claims[0]?.id ?? null);
              }
            }
          } catch {
            // A store failure leaves the empty pane; generation still works.
          }
        }
      } catch (error) {
        if (loadRun !== pdfLoadRunRef.current) return;
        setPdfState({
          status: 'error',
          code: error instanceof PdfRenderError ? error.code : 'E_PDF_LOAD',
          message: messageOf(error),
        });
      }
    },
    [briefStore, sourceId, statusKey],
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

  /** First quote of the active claim; the shipped jump simplification. */
  const activeAnchor = useMemo(() => {
    if (briefState.status !== 'ready' || activeClaimId === null) return null;
    const [first] = anchorsForClaim(briefState.result.anchors, activeClaimId);
    return first ?? null;
  }, [activeClaimId, briefState]);

  const highlightAnchor = useMemo(() => {
    if (activeAnchor === null || activeAnchor.rects.length === 0) return null;
    return { rects: activeAnchor.rects };
  }, [activeAnchor]);

  const handleGenerateBrief = useCallback(async () => {
    if (detached) return;
    if (pdfState.status !== 'ready' || pdfState.docIndex === null) return;
    const { docIndex, fileName, briefSections } = pdfState;

    const run = briefRunRef.current + 1;
    briefRunRef.current = run;
    savedJumpRef.current = null;
    setActiveClaimId(null);
    setRegenerateFailure(null);
    setBriefState({ status: 'loading' });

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

    setBriefState({ status: 'generating', phase: 'prompt' });

    const result = await generateGroundedBrief({
      sourceId: sourceId ?? fileName,
      source: { title: fileName },
      docIndex,
      sections: briefSections,
      provider,
      model,
      // Every click is user-initiated: Regenerate must reach the provider even
      // when this key already has a stored row.
      force: true,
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
    setActiveClaimId(result.brief.sections[0]?.claims[0]?.id ?? null);
  }, [detached, mockBriefProvider, pdfState, resolveProviderNow, sourceId]);

  const handleRegenerateSection = useCallback(
    async (sectionId: string) => {
      if (detached) return;
      if (briefState.status !== 'ready') return;
      if (pdfState.status !== 'ready' || pdfState.docIndex === null) return;
      const section = pdfState.briefSections.find((candidate) => candidate.id === sectionId);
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

      const result = await regenerateBriefSection({
        existing,
        section,
        docIndex,
        provider,
        sourceId: sourceId ?? fileName,
        source: { title: fileName },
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
      const claimIds = new Set(
        result.brief.sections.flatMap((next) => next.claims.map((claim) => claim.id)),
      );
      setActiveClaimId((previous) =>
        previous !== null && claimIds.has(previous)
          ? previous
          : (result.brief.sections[0]?.claims[0]?.id ?? null),
      );
    },
    [briefState, detached, mockBriefProvider, pdfState, resolveProviderNow, sourceId],
  );

  /**
   * Claim click: highlight it, centre its first quote and pulse the rects.
   * The previous offset is saved so Esc can undo the jump.
   */
  const handleClaimActivate = useCallback(
    (claimId: string) => {
      setActiveClaimId(claimId);
      if (briefState.status !== 'ready') return;

      const index = briefClaims.findIndex((claim) => claim.id === claimId);
      if (index === -1) return;

      const viewer = viewerRef.current;
      if (viewer === null) return;

      const [anchor] = anchorsForClaim(briefState.result.anchors, claimId);
      const rect = anchor?.rects[0];
      if (anchor === undefined || anchor.page === null || rect === undefined) {
        savedJumpRef.current = null;
        setAnnouncement(announcementFor(index, { page: null }));
        return;
      }

      const metrics = viewer.getJumpMetrics(anchor.page);
      savedJumpRef.current = { scrollTop: viewer.getScrollTop(), claimId };
      viewer.setScrollTop(
        jumpScrollTarget({
          rectTopOnPage: rect.y,
          pageTop: metrics.pageTop,
          scale: metrics.scale,
          viewportHeight: metrics.viewportHeight,
        }),
      );
      setPulseKey((key) => key + 1);
      setAnnouncement(announcementFor(index, { page: anchor.page }));
    },
    [briefClaims, briefState],
  );

  /** Esc after a jump: back to the old offset and focus on the claim row. */
  const restoreJump = useCallback((): boolean => {
    const saved = savedJumpRef.current;
    if (saved === null) return false;
    savedJumpRef.current = null;
    viewerRef.current?.setScrollTop(saved.scrollTop);
    document.querySelector<HTMLElement>(`[data-claim-id="${saved.claimId}"]`)?.focus();
    setAnnouncement('Returned to your previous reading position.');
    return true;
  }, []);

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

      if (event.key === 'Escape' && selection !== null) {
        event.preventDefault();
        setSelection(null);
        setSelectionError(null);
        return;
      }

      if (event.key === 'Escape') {
        if (restoreJump()) {
          event.preventDefault();
          return;
        }
        if (briefOpen) {
          event.preventDefault();
          setBriefOpen(false);
          return;
        }
        if (notesOpen) {
          event.preventDefault();
          setNotesOpen(false);
          return;
        }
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
  }, [activeId, briefOpen, entries, notesOpen, pdfState.status, restoreJump, selection]);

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
        briefOpen ? 'reader--brief-open' : '',
        notesOpen ? 'reader--notes-open' : '',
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
        <button
          type="button"
          className="btn btn--ghost btn--sm reader-toolbar__brief-toggle"
          aria-expanded={briefOpen}
          aria-controls="reader-brief"
          onClick={handleToggleBrief}
        >
          Brief
        </button>
        <button
          type="button"
          className="btn btn--ghost btn--sm"
          aria-expanded={notesOpen}
          aria-controls="reader-notes"
          onClick={handleToggleNotes}
        >
          Notes
        </button>
      </div>

      <div className="sr-only" role="status" aria-live="polite">
        {announcement}
      </div>

      <div className="reader__body" style={readerStyle}>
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
          annotationPanel={
            <AnnotationInspector
              annotations={annotations}
              hasDocument={documentView === 'stub' || documentView === 'pdf'}
              selectedId={selectedAnnotationId}
              filterColor={annotationFilter}
              loading={annotationsLoading}
              error={annotationError}
              onFilterColor={setAnnotationFilter}
              onSelect={handleAnnotationSelect}
              onUpdate={handleUpdateAnnotation}
              onDelete={handleDeleteAnnotation}
              onLocateManually={handleLocateManually}
            />
          }
          readingStatus={readingStatus}
          backlinkCount={backlinkRows.length}
          onSelect={handleSectionSelect}
          onOpenBacklinks={() =>
            navigate(
              backlinkRows[0] === undefined
                ? '/notes'
                : `/notes?note=${encodeURIComponent(backlinkRows[0].noteId)}`,
            )
          }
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
                            <span
                              className="mono"
                              style={{ fontSize: 10, color: 'var(--muted-2)' }}
                            >
                              chars {activeResolved.charStart} to {activeResolved.charEnd}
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
                {density !== null && isLikelyScanned(density) ? (
                  <p className="field__hint brief-status__error" role="status">
                    <strong>E_PDF_NO_TEXT</strong>, Likely scanned: this PDF has{' '}
                    {density.totalChars} characters over {density.pages} pages, under the{' '}
                    {density.threshold} characters per page this build needs. Search, anchors and
                    briefs need a text layer, and OCR is not supported yet.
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
                sectionTitles={sectionTitles}
                onGenerate={() => void handleGenerateBrief()}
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
                  <h2 className="pane-title">Brief</h2>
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
          value={paneWidths.brief}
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
              onHighlight={(color) => void handleCreateAnnotation(color, 'highlight')}
              onNote={(body) => void handleCreateAnnotation('yellow', 'note', body)}
              onDismiss={() => {
                setSelection(null);
                setSelectionError(null);
              }}
            />
          )}
          {focusRefId !== null ? (
            <div className="library-notice" role="status" style={{ margin: '8px 12px 0' }}>
              <strong>Passage pending resolution.</strong>{' '}
              {focusRef === null
                ? 'This citation is stored as a passage reference.'
                : `“${focusRef.quote ?? focusRef.locator ?? 'Citation'}” (${focusRef.citeKey}).`}{' '}
              The anchor has no rectangles yet, so there is nothing to jump to. Selecting text to
              anchor a passage (M3-01) is not implemented.
            </div>
          ) : null}
          {noteRefError !== null ? (
            <div className="library-notice" role="alert" style={{ margin: '8px 12px 0' }}>
              {noteRefError}
            </div>
          ) : null}
          {pdfState.status === 'ready' ? (
            <PdfViewer
              key={`pdf-${pdfEpoch}`}
              ref={viewerRef}
              doc={pdfState.doc}
              pageSizes={pageSizes}
              anchor={highlightAnchor}
              annotations={annotationPaints}
              selectedAnnotationId={selectedAnnotationId}
              onSelectAnnotation={handleHighlightSelect}
              onTextSelected={handleTextSelected}
              pulseKey={pulseKey > 0 ? pulseKey : undefined}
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
                pageCount={documentView === 'stub' ? 1 : 0}
                scale={1}
                disabled
                status={statusText}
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
              ) : pdfState.status === 'error' ? (
                <div className="reader-pane-state reader-pane-state--error" role="alert">
                  <p className="reader-pane-state__code mono">{pdfState.code}</p>
                  <p>{pdfState.message}</p>
                  <p className="field__hint">
                    Use <strong>Open PDF</strong> to choose another file.
                  </p>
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
          <ReaderNotesPanel
            key={effectiveSourceId}
            sourceId={effectiveSourceId}
            source={clickedRefSource}
            projectId={projectId}
            onClose={() => setNotesOpen(false)}
            onBacklinksChanged={handleBacklinksChanged}
          />
        ) : null}
      </div>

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
