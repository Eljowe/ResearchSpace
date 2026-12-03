import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type FormEvent,
  type KeyboardEvent,
} from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { PlusIcon } from '../../components/Icons';
import { repository } from '../../db/memory';
import { metadataComplete } from '../../lib/csl/derive';
import type { CslItem, CslName } from '../../lib/csl/types';
import type { Note, Source } from '../../lib/db/types';
import { describeError, errorLike, errorMessage } from '../../lib/errors';
import { legacyReadingStatus, type ReadingStatus } from '../../lib/readingStatus';
import {
  type ImportResult,
  type SourceListRow,
  type SourceMetadata,
} from '../../services/contracts';
import { duplicateEntry, scanDuplicates } from '../../services/duplicates';
import { isTauriRuntime } from '../../services/ipc';
import {
  importMetadata,
  lookupMetadata,
  parseBibliographicIdentifier,
  type BibliographicIdentifier,
} from '../../services/metadata';
import { checkDuplicate } from '../../services/merge';
import { listNotes } from '../../services/notes';
import { addProjectSource } from '../../services/projects';
import {
  deleteSource,
  listSources,
  readBrowserReadingStatus,
  setReadingStatus,
  SOURCE_DELETE_NEEDS_DESKTOP_MESSAGE,
  type ListSourcesQuery,
} from '../../services/sources';
import { setSourceTags } from '../../services/tags';
import { ExportDialog, type ExportNotesStatus } from '../export/ExportDialog';
import { sourceFromRow } from '../export/exportModel';
import { AddToProjectButton } from '../projects/AddToProject';
import { ProjectSelect, visibleProjects } from '../projects/ProjectSwitcher';
import { activeProjectOf, refreshProjects, useProjects } from '../projects/projectStore';
import { BacklinksPanel } from './BacklinksPanel';
import { BulkActionBar, type BulkOutcome } from './BulkActionBar';
import { DuplicateDialog } from './DuplicateDialog';
import ImportButton from './ImportButton';
import ImportDialog from './ImportDialog';
import { LibrarySkeletonRows } from './LibrarySkeleton';
import MetadataForm, { type MetadataDraft } from './MetadataForm';
import PaperRow, { ReadingStatusControl } from './PaperRow';
import TagEditor from './TagEditor';
import {
  buildLibraryRows,
  defaultSortOrder,
  filterLibraryRows,
  LIBRARY_OVERSCAN,
  LIBRARY_ROW_HEIGHT,
  libraryCommand,
  nextRowIndex,
  scopeSourcesToProject,
  settledRowScrollTop,
  skeletonRowCount,
  sortLibraryRows,
  visibleRowRange,
  type LibrarySort,
  type LibrarySortOrder,
} from './libraryModel';
import { readLibraryView, withLibraryView, type LibraryStatusFilter } from './libraryView';
import {
  bulkSummaryText,
  checkedIdsInOrder,
  exportSelection,
  setCheckedIds,
  toggleCheckedId,
  type BulkAction,
} from './bulkModel';
import { type DuplicateEntry } from './mergeModel';
import {
  failureLabel,
  filingTargetId,
  importFiledNotice,
  projectFilingProblem,
  type ImportJob,
} from './importQueueModel';
import { listenForPdfDrops, skippedDropText } from './pdfDrop';
import { dialogStack } from './modalStack';
import { clearDraft, draftBase, readDraft, writeDraft, type DraftRecord } from './draftModel';
import { addTag, distinctTags, normalizeTags } from './tagModel';
import './library.css';

type FilterId = LibraryStatusFilter;
type ListState = 'idle' | 'loading' | 'ready' | 'failed';

const FILTERS: Array<{ id: FilterId; label: string }> = [
  { id: 'all', label: 'Any status' },
  { id: 'unread', label: 'Unread' },
  { id: 'skimming', label: 'Skimming' },
  { id: 'read', label: 'Read' },
];

const STATUS_LABELS: Record<ReadingStatus, string> = {
  unread: 'unread',
  skimming: 'skimming',
  read: 'read',
};

/**
 * How long the view waits before it reaches the URL. Long enough to collapse a
 * held `j` into one history-replacing write, short enough that a reload straight
 * after a click still restores it.
 */
const LIBRARY_URL_SETTLE_MS = 150;

/** Progress announcements are throttled, so a 2,000-paper run is not 2,000 renders. */
const BULK_PROGRESS_EVERY = 25;

function authorLine(authors: string[]): string {
  if (authors.length === 0) return 'Unknown authors';
  if (authors.length <= 2) return authors.join(', ');
  return `${authors[0]} et al.`;
}

/** Splits a display name back into CSL parts for the form's initial state. */
function displayNameToCsl(name: string): CslName {
  const trimmed = name.trim();
  const comma = trimmed.lastIndexOf(',');
  if (comma > 0) {
    const family = trimmed.slice(0, comma).trim();
    const given = trimmed.slice(comma + 1).trim();
    return given.length > 0 ? { family, given } : { family };
  }

  const parts = trimmed.split(/\s+/).filter((part) => part.length > 0);
  if (parts.length >= 2) {
    const family = parts[parts.length - 1] ?? trimmed;
    return { family, given: parts.slice(0, -1).join(' ') };
  }
  return { literal: trimmed };
}

/** The seed rows carry display fields; the form edits a CSL record. */
function cslFromSource(source: Source): CslItem {
  const csl: CslItem = {
    id: source.id,
    type: 'other',
    title: source.title,
  };

  const authors = source.authors.map(displayNameToCsl);
  if (authors.length > 0) {
    csl.author = authors;
  }
  if (source.year !== null) {
    csl.issued = { 'date-parts': [[source.year]] };
  }
  if (source.venue.trim().length > 0) {
    csl['container-title'] = source.venue;
  }

  return csl;
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return (
    target.tagName === 'INPUT' ||
    target.tagName === 'TEXTAREA' ||
    target.tagName === 'SELECT' ||
    target.isContentEditable
  );
}

/**
 * Text entry keeps Escape for itself (a field's own revert), while a check and a
 * row button do not: Escape on them still closes the inspector.
 */
function isTextEntryTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target instanceof HTMLInputElement) {
    return target.type !== 'checkbox' && target.type !== 'radio';
  }
  return target.tagName === 'TEXTAREA' || target.tagName === 'SELECT' || target.isContentEditable;
}

/**
 * A control inside a row: the title link, the checkbox, Edit, the project menu.
 * `Enter` and `o` belong to whatever has focus, so a focused control keeps them
 * instead of opening the reader as well.
 */
const LIST_CONTROL_SELECTOR = 'a, button, input, select, textarea, summary, [role="button"]';

function isListControlTarget(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest(LIST_CONTROL_SELECTOR) !== null;
}

function errorText(caught: unknown): string {
  return describeError(caught);
}

/**
 * The mounted row element for one id. The virtual window can remount the rows
 * around a selection, so the lookup goes through the DOM attribute rather than
 * a captured element.
 */
function rowElement(container: HTMLElement | null, id: string): HTMLElement | null {
  if (container === null) return null;
  const rows = Array.from(container.querySelectorAll<HTMLElement>('tbody tr[data-row-id]'));
  return rows.find((row) => row.dataset.rowId === id) ?? null;
}

/** The row a key event came from, or null when the focus is outside the rows. */
function focusedRowId(target: EventTarget | null): string | null {
  if (!(target instanceof Element)) return null;
  const row = target.closest<HTMLElement>('tr[data-row-id]');
  return row?.dataset.rowId ?? null;
}

/** Which inline state the Add-by-DOI form shows under the input. */
type AddProblemKind = 'invalid' | 'not-found' | 'network' | 'desktop' | 'filing';

interface AddProblem {
  kind: AddProblemKind;
  message: string;
  /** A network failure gets a Retry button; the others need a different input. */
  retry: boolean;
}

/**
 * Maps one failed lookup to the copy the form shows. The provider's own body is
 * never rendered (UX section 16): a 404 becomes "no record", anything else on
 * the metadata service becomes a retryable reachability problem.
 */
function addProblemFor(caught: unknown, identifier: BibliographicIdentifier): AddProblem {
  const error = errorLike(caught);
  const label = identifier.kind === 'doi' ? 'DOI' : 'arXiv id';

  if (error.code === 'E_VALIDATION') {
    return {
      kind: 'invalid',
      message: `The metadata service rejected ${identifier.value} as a ${label}. Check it and try again.`,
      retry: false,
    };
  }

  if (error.code === 'E_METADATA_UPSTREAM') {
    if (/\b404\b|not found/i.test(error.message ?? '')) {
      return {
        kind: 'not-found',
        message: `No record was found for ${identifier.value}. Check the ${label}, or import the PDF instead.`,
        retry: false,
      };
    }
    return {
      kind: 'network',
      message: 'The metadata service could not be reached. Check the connection and try again.',
      retry: true,
    };
  }

  return { kind: 'network', message: errorMessage(error), retry: true };
}

export default function Library() {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  // The query is read once on mount; from then on the controls own the view and
  // write it back, so reloading or reopening a linked URL restores it exactly.
  const [initialView] = useState(() => readLibraryView(searchParams));
  const isDesktop = isTauriRuntime();
  const projects = useProjects();
  const activeProject = activeProjectOf(projects);
  const activeProjectId = projects.activeId;
  const [sources, setSources] = useState<Source[]>(() => repository.listSources());
  const [statusFilter, setStatusFilter] = useState<FilterId>(initialView.status);
  const [doi, setDoi] = useState('');
  const [doiBusy, setDoiBusy] = useState(false);
  const [doiProblem, setDoiProblem] = useState<AddProblem | null>(null);
  const [doiRetry, setDoiRetry] = useState<BibliographicIdentifier | null>(null);
  // The project the identifier form files into. It starts on the active project
  // and follows every active-project switch; an explicit choice holds until then.
  const [doiTarget, setDoiTarget] = useState<string>(activeProjectId ?? 'none');
  const [duplicateBusy, setDuplicateBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(initialView.selectedId);
  const [exportOpen, setExportOpen] = useState(false);
  const [duplicate, setDuplicate] = useState<DuplicateEntry | null>(null);
  // The project the duplicate dialog may file the existing paper into; only the
  // identifier form knows one, so the scan and PDF-import paths pass null.
  const [duplicateProject, setDuplicateProject] = useState<{ id: string; name: string } | null>(
    null,
  );
  // Rows merged into a keeper stay in the shared repository (it has no delete),
  // so the screen hides them for this session.
  const [mergedAway, setMergedAway] = useState<ReadonlySet<string>>(() => new Set());
  const exportTrigger = useRef<HTMLButtonElement>(null);

  // The import dialog owns the queue; the page only opens it and refreshes.
  const [importOpen, setImportOpen] = useState(false);
  const [droppedPaths, setDroppedPaths] = useState<readonly string[]>([]);
  const [droppedFiles, setDroppedFiles] = useState<readonly File[]>([]);
  const [droppedSkipped, setDroppedSkipped] = useState(0);
  const importTrigger = useRef<HTMLButtonElement>(null);

  // Tags are saved through `services/tags`; the overlay keeps the rows in step
  // with the last save without rewriting the shared in-memory repository.
  const [tagOverlay, setTagOverlay] = useState<Record<string, string[]>>({});
  const [tagFilter, setTagFilter] = useState<string | null>(initialView.tag);

  // Notes feed the export's cited-only scope from the notes service, not the
  // browser seed, so a desktop export matches what the Notes screen holds.
  const [notes, setNotes] = useState<Note[]>([]);
  const [notesStatus, setNotesStatus] = useState<ExportNotesStatus>('loading');
  const [notesError, setNotesError] = useState<string | null>(null);
  const [notesToken, setNotesToken] = useState(0);

  // Reading status is written through `services/sources`; the overlay is what
  // the browser list re-renders from, and the desktop reload reads the DB.
  const [readingOverlay, setReadingOverlay] = useState<Record<string, ReadingStatus>>({});
  const [statusBusy, setStatusBusy] = useState(false);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);

  const [deleteConfirming, setDeleteConfirming] = useState(false);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const [sort, setSort] = useState<LibrarySort>(initialView.sort);
  const [order, setOrder] = useState<LibrarySortOrder>(initialView.order);

  // Below the full shell the project list is a disclosure, closed on first
  // paint so the list owns the whole width. The state is deliberately not
  // persisted: a resize back to full shows the sidebar through CSS, and a
  // fresh narrow load starts with the list.
  const [filtersOpen, setFiltersOpen] = useState(false);

  const [desktopRows, setDesktopRows] = useState<SourceListRow[] | null>(null);
  const [listState, setListState] = useState<ListState>('idle');
  const [listError, setListError] = useState<string | null>(null);
  const [reloadToken, setReloadToken] = useState(0);

  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(600);
  const scrollRef = useRef<HTMLDivElement>(null);
  // The row that `j`/`k` selected and still has to take focus. The destination
  // row can be outside the mounted window until `revealRow`'s scroll settles,
  // so the request survives until the row exists.
  const pendingRowFocus = useRef<string | null>(null);

  // The inspector is revealed (scrolled to and focused) only by a row's Edit
  // action; j/k moves the selection without moving the page. Below 1800px the
  // panel sits under a tall table, so selecting alone looked like nothing.
  const inspectorRef = useRef<HTMLElement>(null);
  const pendingInspectorReveal = useRef<string | null>(null);
  const [inspectorRevealToken, setInspectorRevealToken] = useState(0);
  // Set when a closed inspector held the focus, so the list takes it back.
  const restoreListFocus = useRef(false);

  // Unsaved inspector edits, one draft per source id. Refs because a draft is
  // written on every keystroke and must not re-render the table.
  const metadataDrafts = useRef(new Map<string, DraftRecord<MetadataDraft>>());
  const tagDrafts = useRef(new Map<string, string>());

  // Bulk selection: the ids checked in the list plus the state of the last run.
  const [checked, setChecked] = useState<ReadonlySet<string>>(() => new Set());
  const [bulkBusy, setBulkBusy] = useState(false);
  const [bulkOutcome, setBulkOutcome] = useState<BulkOutcome>({ status: 'idle' });

  // The view is written to the URL once it settles: one replace per interaction
  // instead of a history entry per keystroke, and nothing at all when the query
  // already matches, so an incoming link or a back/forward move is left alone.
  const view = useMemo(
    () => ({ sort, order, status: statusFilter, tag: tagFilter, selectedId }),
    [sort, order, statusFilter, tagFilter, selectedId],
  );

  // A write that is still waiting for the settle delay. Opening a paper commits
  // it first: the reader route's chunk can outlast the delay, and a `replace`
  // fired mid-transition would undo the navigation (M1-06).
  const pendingViewWrite = useRef<{ params: URLSearchParams; timer: number } | null>(null);

  useEffect(() => {
    const current = searchParams.toString();
    const next = withLibraryView(searchParams, view);
    if (next.toString() === current) return undefined;

    const timer = window.setTimeout(() => {
      pendingViewWrite.current = null;
      setSearchParams(next, { replace: true });
    }, LIBRARY_URL_SETTLE_MS);
    pendingViewWrite.current = { params: next, timer };
    return () => {
      window.clearTimeout(timer);
      pendingViewWrite.current = null;
    };
  }, [view, searchParams, setSearchParams]);

  /**
   * Commits a view write that is still settling. Called on the way to the
   * reader so the pending `replace` cannot fire during the lazy chunk load and
   * leave the URL on the library with no reader mounted.
   */
  const flushViewWrite = useCallback((): void => {
    const pending = pendingViewWrite.current;
    if (pending === null) return;
    pendingViewWrite.current = null;
    window.clearTimeout(pending.timer);
    setSearchParams(pending.params, { replace: true });
  }, [setSearchParams]);

  const openImport = useCallback(
    (paths: readonly string[] = [], files: readonly File[] = [], skipped = 0): void => {
      setDroppedPaths([...paths]);
      setDroppedFiles([...files]);
      setDroppedSkipped(skipped);
      setImportOpen(true);
    },
    [],
  );

  const closeImport = useCallback((): void => {
    setImportOpen(false);
    setDroppedPaths([]);
    setDroppedFiles([]);
    setDroppedSkipped(0);
    importTrigger.current?.focus();
  }, []);

  // The identifier form's filing target follows the active project. Keeping the
  // choice in state lets the user override it without touching the switcher.
  useEffect(() => {
    setDoiTarget(activeProjectId ?? 'none');
  }, [activeProjectId]);

  const tagsFor = useCallback(
    (source: Source): readonly string[] => tagOverlay[source.id] ?? source.tags,
    [tagOverlay],
  );

  const statusFor = useCallback(
    (source: Source): ReadingStatus =>
      readingOverlay[source.id] ??
      readBrowserReadingStatus(source.id) ??
      legacyReadingStatus(source),
    [readingOverlay],
  );

  const liveSources = useMemo(
    () => sources.filter((source) => !mergedAway.has(source.id)),
    [sources, mergedAway],
  );

  const scopedSources = useMemo(
    () =>
      scopeSourcesToProject(
        liveSources,
        activeProjectId,
        projects.activeMembers,
        projects.membersStatus,
      ),
    [liveSources, activeProjectId, projects.activeMembers, projects.membersStatus],
  );

  const browserRows = useMemo(() => {
    const rows = buildLibraryRows(scopedSources, {
      readTags: tagsFor,
      readReadingStatus: statusFor,
    });

    return sortLibraryRows(
      filterLibraryRows(rows, {
        readingStatus: statusFilter === 'all' ? null : statusFilter,
        tag: tagFilter,
      }),
      sort,
      order,
    );
  }, [scopedSources, tagsFor, statusFor, statusFilter, tagFilter, sort, order]);

  useEffect(() => {
    if (!isDesktop) return undefined;

    let cancelled = false;
    setListState('loading');

    const query: ListSourcesQuery = { sort, order, hiddenIds: mergedAway };
    if (statusFilter !== 'all') query.readingStatus = statusFilter;
    if (tagFilter !== null) query.tag = tagFilter;
    if (activeProjectId !== null) query.projectId = activeProjectId;

    listSources(query)
      .then((rows) => {
        if (cancelled) return;
        setDesktopRows(rows);
        setListState('ready');
        setListError(null);
      })
      .catch((caught: unknown) => {
        if (cancelled) return;
        setDesktopRows([]);
        setListState('failed');
        setListError(errorText(caught));
      });

    return () => {
      cancelled = true;
    };
  }, [
    isDesktop,
    sort,
    order,
    statusFilter,
    tagFilter,
    mergedAway,
    reloadToken,
    sources,
    tagOverlay,
    readingOverlay,
    activeProjectId,
    // Project membership lands after the source row does (the import dialog
    // files it once the page has accepted the paper), so the scoped query has
    // to run again when the member set changes or the new paper never appears.
    projects.activeMembers,
  ]);

  useEffect(() => {
    const element = scrollRef.current;
    if (element === null) return undefined;

    const measure = (): void => setViewportHeight(element.clientHeight || 600);
    measure();
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, []);

  // Dropping PDFs anywhere on Library opens the dialog with those files. In
  // Tauri the OS owns drag and drop, so the webview reports real paths; the
  // dialog takes over the subscription while it is open. A registration failure
  // is logged, and the import button (and the dialog's Browse…) still work.
  useEffect(() => {
    if (!isDesktop || importOpen) return undefined;

    let cancelled = false;
    let unlisten: (() => void) | undefined;

    void listenForPdfDrops((outcome) => {
      if (outcome.kind !== 'drop') return;
      if (outcome.paths.length > 0) {
        openImport(outcome.paths, [], outcome.skipped);
        return;
      }
      // A folder or a non-PDF was dropped and no dialog opens for it, so the
      // page itself says why nothing happened (UX section 4).
      const skippedMessage = skippedDropText(outcome.skipped);
      if (skippedMessage !== null) setNotice(skippedMessage);
    })
      .then((off) => {
        if (cancelled) off();
        else unlisten = off;
      })
      .catch((error: unknown) => {
        console.warn('researchSpace: drag and drop subscription failed', errorLike(error).code);
      });

    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [isDesktop, importOpen, openImport]);

  useEffect(() => {
    setStatusNotice(null);
    setDeleteConfirming(false);
    setDeleteError(null);
  }, [selectedId]);

  const displayRows = isDesktop ? (desktopRows ?? []) : browserRows;
  /** The first paint of the desktop table: the skeleton stands in for every row. */
  const loadingFirstPaint = listState === 'loading' && displayRows.length === 0;
  /** A project switch waits on its membership read; keep the skeleton meanwhile. */
  const membershipLoading = activeProjectId !== null && projects.membersStatus === 'loading';
  /** A failed membership read shows an error, not an empty "no papers" library. */
  const membershipFailed = activeProjectId !== null && projects.membersStatus === 'failed';
  const showSkeleton = loadingFirstPaint || membershipLoading;

  const rowWindow = visibleRowRange({
    scrollTop,
    viewportHeight,
    rowHeight: LIBRARY_ROW_HEIGHT,
    total: displayRows.length,
    overscan: LIBRARY_OVERSCAN,
  });
  const windowRows = displayRows.slice(rowWindow.start, rowWindow.end);
  const topSpacer = rowWindow.offset;
  const bottomSpacer = rowWindow.totalHeight - rowWindow.end * LIBRARY_ROW_HEIGHT;
  /**
   * The one row in the tab order: the selected row while it is mounted, and the
   * first mounted row otherwise, so an empty selection still has a tab stop.
   */
  const tabbableRowId =
    selectedId !== null && windowRows.some((row) => row.id === selectedId)
      ? selectedId
      : (windowRows[0]?.id ?? null);

  /**
   * Closing the inspector. Focus goes back to the list only when the panel held
   * it; the row's own Edit button stays focused otherwise, so a toggle does not
   * jump the page back to the top of a long list.
   */
  const closeInspector = useCallback((): void => {
    const inspector = inspectorRef.current;
    const active = document.activeElement;
    restoreListFocus.current =
      inspector !== null && active instanceof Node && inspector.contains(active);
    setSelectedId(null);
  }, []);

  /** A row's Edit: select, then scroll the inspector into view and focus it. */
  const handleRowEdit = useCallback(
    (id: string): void => {
      if (id === selectedId) {
        closeInspector();
        return;
      }
      pendingInspectorReveal.current = id;
      setSelectedId(id);
      setInspectorRevealToken((token) => token + 1);
    },
    [selectedId, closeInspector],
  );

  // The inspector sits under the table below 1800px, so selecting a paper used
  // to look like nothing happened. Only Edit asks for this; j/k never does.
  useLayoutEffect(() => {
    const pendingId = pendingInspectorReveal.current;
    if (pendingId === null) return;
    if (pendingId !== selectedId) {
      pendingInspectorReveal.current = null;
      return;
    }
    const element = inspectorRef.current;
    if (element === null) return;
    pendingInspectorReveal.current = null;
    element.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    // The scroll above is the reveal; focusing must not scroll the panel's own
    // scrollport back to its top.
    element.focus({ preventScroll: true });
  }, [selectedId, inspectorRevealToken]);

  // Closing from the inspector would drop the focus to the body, so the list
  // takes it back: the first mounted row is the one row in the tab order.
  useLayoutEffect(() => {
    if (!restoreListFocus.current) return;
    restoreListFocus.current = false;
    const container = scrollRef.current;
    if (container === null) return;
    const firstRow = container.querySelector<HTMLElement>('tbody tr[data-row-id]');
    if (firstRow !== null) firstRow.focus({ preventScroll: true });
    else container.focus();
  }, [selectedId]);

  // Escape clears the selection and closes the inspector. A dialog owns Escape
  // while one is open, another handler that already acted keeps it
  // (`defaultPrevented`), and a field keeps it for its own revert.
  useEffect(() => {
    if (selectedId === null) return undefined;

    const onKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      if (dialogStack.size() > 0) return;
      if (isTextEntryTarget(event.target)) return;
      event.preventDefault();
      closeInspector();
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [selectedId, closeInspector]);

  // `j`/`k` move the selection and the DOM focus together. The row may only be
  // mounted after the scroll the reveal caused, so this runs again whenever the
  // window changes and clears its request once the row has the focus.
  useLayoutEffect(() => {
    const pendingId = pendingRowFocus.current;
    if (pendingId === null) return;
    if (pendingId !== selectedId) {
      pendingRowFocus.current = null;
      return;
    }
    const element = rowElement(scrollRef.current, pendingId);
    if (element === null) return;
    pendingRowFocus.current = null;
    // `revealRow` already scrolled the container; focusing must not scroll it again.
    element.focus({ preventScroll: true });
  }, [selectedId, rowWindow.start, rowWindow.end]);

  // Bulk selection works on the rows the list is showing; a checked id that a
  // filter hides stays checked but is not acted on until it is shown again.
  const checkedRows = displayRows.filter((row) => checked.has(row.id));
  const allChecked = displayRows.length > 0 && displayRows.every((row) => checked.has(row.id));
  const selectAllRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (selectAllRef.current === null) return;
    selectAllRef.current.indeterminate = checkedRows.length > 0 && !allChecked;
  }, [checkedRows.length, allChecked]);

  const availableTags = useMemo(() => distinctTags(displayRows, (row) => row.tags), [displayRows]);
  const doiProjectOptions = visibleProjects(projects);

  // Keep an active filter on screen even when its last paper lost the tag, so
  // the row never becomes an invisible filter the user cannot clear.
  const tagChips = useMemo(() => {
    if (tagFilter === null || availableTags.includes(tagFilter)) return availableTags;
    return [...availableTags, tagFilter];
  }, [availableTags, tagFilter]);

  // No rows, no project and nothing narrowing the list is a library that has
  // never been used, not a filter that matched nothing.
  const firstRun =
    displayRows.length === 0 &&
    activeProject === undefined &&
    statusFilter === 'all' &&
    tagFilter === null;

  const handleTagsSaved = useCallback((sourceId: string, tags: string[]): void => {
    setTagOverlay((previous) => ({ ...previous, [sourceId]: tags }));
    setReloadToken((token) => token + 1);
    tagDrafts.current.delete(sourceId);
  }, []);

  // Notes feed the cited-only scope from the notes service, so a desktop export
  // reads the stored notes rather than the browser seed. The retry token re-runs
  // the same query after a failure.
  useEffect(() => {
    let cancelled = false;
    setNotesStatus('loading');
    setNotesError(null);

    listNotes(activeProjectId ?? undefined)
      .then((records) => {
        if (cancelled) return;
        setNotes(
          records.map((record) => ({
            id: record.id,
            title: record.title ?? '',
            body: record.body,
            sourceIds: [],
            tags: [],
            updatedAt: record.updatedAt,
          })),
        );
        setNotesStatus('ready');
      })
      .catch((caught: unknown) => {
        if (cancelled) return;
        setNotes([]);
        setNotesStatus('failed');
        setNotesError(errorText(caught));
      });

    return () => {
      cancelled = true;
    };
  }, [activeProjectId, notesToken]);

  // The export covers exactly the rows the table shows: desktop rows go through
  // the same `sourceFromRow` the inspector uses, and the browser keeps its
  // repository sources in the visible order.
  const exportSources = useMemo<Source[]>(() => {
    if (isDesktop) return displayRows.map(sourceFromRow);

    const byId = new Map(scopedSources.map((source) => [source.id, source] as const));
    return displayRows.flatMap((row) => {
      const source = byId.get(row.id);
      return source === undefined ? [] : [source];
    });
  }, [isDesktop, displayRows, scopedSources]);

  // The duplicate dialog names a row by looking its id up in `sources`. On
  // desktop the rows come from `sources_list`, so convert them there instead of
  // showing raw ids; the browser repository entries win when both know an id.
  const dialogSources = useMemo<Source[]>(() => {
    const byId = new Map<string, Source>();
    for (const source of liveSources) byId.set(source.id, source);
    for (const row of displayRows) {
      if (!byId.has(row.id)) byId.set(row.id, sourceFromRow(row));
    }
    return [...byId.values()];
  }, [liveSources, displayRows]);

  const selectedRow = displayRows.find((row) => row.id === selectedId) ?? null;
  const selectedLive = liveSources.find((source) => source.id === selectedId);
  const selected =
    isDesktop || selectedLive === undefined
      ? selectedRow === null
        ? undefined
        : sourceFromRow(selectedRow)
      : selectedLive;
  const selectedCsl = selected === undefined ? null : cslFromSource(selected);
  const selectedTags = selectedRow?.tags ?? (selected === undefined ? [] : tagsFor(selected));
  const selectedStatus =
    selectedRow?.readingStatus ?? (selected === undefined ? 'unread' : statusFor(selected));

  /**
   * Drafts for the selected paper. A metadata draft is offered only while the
   * saved CSL still matches the one it was written against, so a newer save
   * elsewhere is never overwritten by an older edit; a tag draft is only the
   * half-typed add field, never the saved list.
   */
  const selectedMetadataDraft =
    selected === undefined || selectedCsl === null
      ? undefined
      : readDraft(metadataDrafts.current, selected.id, draftBase(selectedCsl));
  const selectedTagDraft = selected === undefined ? undefined : tagDrafts.current.get(selected.id);

  const refresh = (message: string | null): void => {
    setSources(repository.listSources());
    setReloadToken((token) => token + 1);
    setNotice(message);
  };

  // A bulk run reports through the bar's single live region, so the list
  // reloads without also writing a page notice.
  const silentRefresh = (): void => {
    setSources(repository.listSources());
    setReloadToken((token) => token + 1);
  };

  const handleImported = (result: ImportResult): void => {
    if (!isDesktop && repository.getSource(result.sourceId) === undefined) {
      repository.addSource({
        id: result.sourceId,
        title: result.status === 'duplicate' ? 'Existing PDF' : 'Imported PDF',
        authors: [],
        year: null,
        venue: result.status === 'duplicate' ? 'Already in library' : 'Local PDF',
        status: 'queued',
        tags: ['pdf'],
        kind: 'pdf',
        addedAt: new Date().toISOString(),
        progress: 0,
      });
    }

    if (result.status === 'duplicate') {
      // The dialog offers Open and an idempotent merge into the existing row.
      setDuplicateProject(null);
      setDuplicate({ kind: 'same-hash', sourceId: result.sourceId });
      refresh(null);
      return;
    }

    refresh('PDF imported.');
  };

  // The queue reports one finished job at a time; duplicates keep going through
  // the same DuplicateDialog flow the single-file import used.
  const handleImportFinished = (job: ImportJob): void => {
    if (job.sourceId !== undefined) {
      handleImported({
        status: job.status === 'duplicate' ? 'duplicate' : 'imported',
        sourceId: job.sourceId,
      });
      return;
    }
    setNotice(`${job.name}: ${failureLabel(job.errorCode)}.`);
  };

  // A plain browser has no OS drag event, so an HTML5 drop on the page opens
  // the dialog with the picked files. The dialog stops its own drops bubbling.
  const pageDropProps = isDesktop
    ? {}
    : {
        onDragOver: (event: DragEvent<HTMLDivElement>) => {
          if (event.dataTransfer.types.includes('Files')) event.preventDefault();
        },
        onDrop: (event: DragEvent<HTMLDivElement>) => {
          const files = Array.from(event.dataTransfer.files);
          if (files.length === 0) return;
          event.preventDefault();
          openImport([], files);
        },
      };

  const handleMerged = (keepId: string, absorbId: string): void => {
    if (keepId !== absorbId) {
      setMergedAway((previous) => {
        const next = new Set(previous);
        next.add(absorbId);
        return next;
      });

      // Tags ride on the source row in the desktop build; the overlay holds
      // them here, so fold the absorbed list into the keeper and drop its key.
      setTagOverlay((previous) => {
        const keepTags = previous[keepId] ?? repository.getSource(keepId)?.tags ?? [];
        const absorbTags = previous[absorbId] ?? repository.getSource(absorbId)?.tags ?? [];
        const next: Record<string, string[]> = {
          ...previous,
          [keepId]: normalizeTags([...keepTags, ...absorbTags]),
        };
        delete next[absorbId];
        return next;
      });

      setSelectedId((current) => (current === absorbId ? keepId : current));
    }

    setSources(repository.listSources());
    setReloadToken((token) => token + 1);
    setNotice('Duplicate merged into the kept paper.');
  };

  const handleFindDuplicates = (): void => {
    if (duplicateBusy) return;
    setNotice(null);

    setDuplicateBusy(true);

    void scanDuplicates()
      .then((groups) => {
        const [group] = groups;
        if (group === undefined) {
          setNotice('No duplicates found. Papers match by identical file bytes or a shared DOI.');
          return;
        }

        if (groups.length > 1) {
          setNotice(
            `${groups.length} duplicate groups found. Showing the first; run the scan again after merging.`,
          );
        }
        setDuplicateProject(null);
        setDuplicate(duplicateEntry(group));
      })
      .catch((caught: unknown) => {
        setNotice(errorText(caught));
      })
      .finally(() => {
        setDuplicateBusy(false);
      });
  };

  // Every keystroke records the draft against the CSL the form was mounted with
  // (the form supplies that base), so a selection change (or a clear) can hand it
  // back while a save that moved the record underneath it drops it instead.
  const handleMetadataDraft = (draft: MetadataDraft, base: string): void => {
    if (selected === undefined) return;
    writeDraft(metadataDrafts.current, selected.id, base, draft);
  };

  const handleSaved = (source: SourceMetadata): void => {
    const id = source.id;
    clearDraft(metadataDrafts.current, id);
    tagDrafts.current.delete(id);
    repository.updateSource(id, {
      title: source.title.length > 0 ? source.title : 'Untitled',
      authors: source.authors.length > 0 ? source.authors.split('; ') : [],
      year: source.year,
      venue: source.container ?? 'Unknown venue',
      doi: source.doi,
    });
    refresh(
      source.metadataIncomplete
        ? 'Metadata saved. Some required fields are still missing.'
        : 'Metadata saved.',
    );
  };

  const closeExport = (): void => {
    setExportOpen(false);
    exportTrigger.current?.focus();
  };

  // Reopening after a failed notes load retries it, so the cited scope can
  // recover without leaving the library.
  const openExport = (): void => {
    if (notesStatus === 'failed') setNotesToken((token) => token + 1);
    setExportOpen(true);
  };

  // Add by DOI / arXiv: parse what was typed, look it up, and only then write.
  // The optional target files the new paper into that project in the same step.
  // Importing the same DOI twice is not an error: the dialog offers to open the
  // paper, link a file, or add the existing paper to that project.
  const importByIdentifier = (
    identifier: BibliographicIdentifier,
    targetProjectId: string | null,
  ): void => {
    setDoiBusy(true);
    setDoiProblem(null);
    setDoiRetry(null);
    setNotice(null);

    const doi = identifier.kind === 'doi' ? identifier.value : undefined;
    const targetProject =
      targetProjectId === null
        ? null
        : (projects.projects.find((project) => project.id === targetProjectId) ?? null);
    const targetName = targetProject?.name ?? null;

    void (async () => {
      const lookup = await lookupMetadata(identifier);

      if (doi !== undefined) {
        const status = await checkDuplicate({ doi });
        if (status.existingSourceId !== null) {
          setDoi('');
          setDuplicateProject(
            targetProject === null ? null : { id: targetProject.id, name: targetProject.name },
          );
          setDuplicate({ kind: 'same-doi', sourceId: status.existingSourceId });
          return;
        }
      }

      const result = await importMetadata(
        lookup.csl,
        doi,
        identifier.kind === 'arxiv' ? identifier.value : undefined,
      );

      if (result.status === 'duplicate') {
        setDoi('');
        setDuplicateProject(
          targetProject === null ? null : { id: targetProject.id, name: targetProject.name },
        );
        setDuplicate({ kind: 'same-doi', sourceId: result.sourceId });
        return;
      }

      setDoi('');
      if (targetProjectId === null) {
        refresh(importFiledNotice(lookup.csl.title, null));
        return;
      }

      try {
        await addProjectSource(targetProjectId, result.sourceId);
        await refreshProjects();
        refresh(importFiledNotice(lookup.csl.title, targetName));
      } catch (caught) {
        // The import succeeded, so it must not be undone: only the membership
        // failed, and the row action is the next step.
        refresh(null);
        setDoiProblem({
          kind: 'filing',
          message: projectFilingProblem(
            lookup.csl.title,
            targetName ?? 'the project',
            errorLike(caught).code,
          ),
          retry: false,
        });
      }
    })()
      .catch((caught: unknown) => {
        const problem = addProblemFor(caught, identifier);
        setDoiProblem(problem);
        setDoiRetry(problem.retry ? identifier : null);
      })
      .finally(() => {
        setDoiBusy(false);
      });
  };

  const handleAddByDoi = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    const raw = doi.trim();
    if (raw.length === 0 || doiBusy) return;

    const identifier = parseBibliographicIdentifier(raw);
    if (identifier === null) {
      setDoiProblem({
        kind: 'invalid',
        message: 'Enter a DOI (10.…/…) or an arXiv id such as 1706.03762, hep-th/9901001.',
        retry: false,
      });
      setDoiRetry(null);
      return;
    }

    if (!isDesktop) {
      setDoiProblem({
        kind: 'desktop',
        message: 'Adding by DOI or arXiv needs the desktop app.',
        retry: false,
      });
      setDoiRetry(null);
      return;
    }

    importByIdentifier(identifier, filingTargetId(activeProjectId, doiTarget));
  };

  const handleSortChange = (next: LibrarySort): void => {
    setSort(next);
    setOrder(defaultSortOrder(next));
  };

  const handleSetReadingStatus = (next: ReadingStatus): void => {
    if (selected === undefined || statusBusy) return;

    setStatusBusy(true);
    void setReadingStatus(selected.id, next, { manual: true })
      .then((saved) => {
        setReadingOverlay((previous) => ({
          ...previous,
          [saved.sourceId]: saved.readingStatus,
        }));
        setReloadToken((token) => token + 1);
        setStatusNotice(
          saved.readingStatus === next
            ? `Reading status set to ${STATUS_LABELS[saved.readingStatus]}.`
            : `Reading status stayed ${STATUS_LABELS[saved.readingStatus]}.`,
        );
      })
      .catch((caught: unknown) => {
        setStatusNotice(errorText(caught));
      })
      .finally(() => {
        setStatusBusy(false);
      });
  };

  // The only delete path. The desktop command soft-deletes the row; the follow-up
  // list load drops it from the table and the counts. Notes, briefs and the
  // stored PDF stay on disk, which the confirmation and the notice both say.
  const handleDelete = (): void => {
    if (selected === undefined || deleteBusy) return;

    const id = selected.id;
    const title = selected.title;
    setDeleteBusy(true);
    setDeleteError(null);
    void deleteSource(id)
      .then(() => {
        setDeleteConfirming(false);
        closeInspector();
        clearDraft(metadataDrafts.current, id);
        tagDrafts.current.delete(id);
        setReadingOverlay((previous) => {
          if (!(id in previous)) return previous;
          const next = { ...previous };
          delete next[id];
          return next;
        });
        refresh(`Deleted “${title}”. Its notes and briefs stay; the PDF stays on disk.`);
      })
      .catch((caught: unknown) => {
        setDeleteError(errorText(caught));
      })
      .finally(() => {
        setDeleteBusy(false);
      });
  };

  const revealRow = (index: number): void => {
    const element = scrollRef.current;
    if (element === null) return;

    const top = index * LIBRARY_ROW_HEIGHT;
    const bottom = top + LIBRARY_ROW_HEIGHT;
    if (top < element.scrollTop) element.scrollTop = top;
    else if (bottom > element.scrollTop + element.clientHeight) {
      element.scrollTop = bottom - element.clientHeight;
    }
  };

  const toggleChecked = useCallback((id: string): void => {
    setChecked((previous) => toggleCheckedId(previous, id));
  }, []);

  const toggleAllChecked = (): void => {
    setChecked((previous) => {
      const every = displayRows.length > 0 && displayRows.every((row) => previous.has(row.id));
      return setCheckedIds(
        previous,
        displayRows.map((row) => row.id),
        !every,
      );
    });
  };

  const clearChecked = (): void => {
    setChecked(new Set());
    setBulkOutcome({ status: 'idle' });
  };

  /**
   * Runs one action over the checked papers, one service call at a time.
   *
   * There is no bulk command: `source_tags_set`, `source_reading_status_set` and
   * `source_delete` each take a single id. Sequential awaits keep the window
   * responsive (no frozen loop), progress is announced every
   * `BULK_PROGRESS_EVERY` items, and only counts reach the summary — a command
   * error can carry a path, so the message is never shown.
   */
  const runBulk = async (
    action: BulkAction,
    ids: readonly string[],
    apply: (id: string) => Promise<'ok' | 'skipped'>,
  ): Promise<void> => {
    if (ids.length === 0 || bulkBusy) return;

    setBulkBusy(true);
    setBulkOutcome({ status: 'running', action, done: 0, total: ids.length });

    let succeeded = 0;
    let skipped = 0;
    let failed = 0;

    for (const [index, id] of ids.entries()) {
      try {
        const result = await apply(id);
        if (result === 'ok') succeeded += 1;
        else skipped += 1;
      } catch {
        failed += 1;
      }

      if (index % BULK_PROGRESS_EVERY === 0) {
        setBulkOutcome({ status: 'running', action, done: index, total: ids.length });
      }
    }

    setBulkOutcome({
      status: 'done',
      message: bulkSummaryText({ action, succeeded, skipped, failed }),
    });
    setBulkBusy(false);
  };

  const handleBulkAddTag = (raw: string): void => {
    const tag = raw.trim();
    if (tag.length === 0) return;

    const ids = checkedIdsInOrder(checked, displayRows);
    const saved = new Map<string, string[]>();

    void runBulk('tag', ids, async (id) => {
      const row = displayRows.find((candidate) => candidate.id === id);
      if (row === undefined) return 'skipped';

      const next = addTag(row.tags, tag);
      if (next.outcome !== 'added') return 'skipped';

      const stored = await setSourceTags(id, next.tags);
      saved.set(id, stored.tags);
      return 'ok';
    }).then(() => {
      if (saved.size === 0) return;
      // One overlay update for the whole run, then one list reload.
      setTagOverlay((previous) => {
        const next = { ...previous };
        for (const [sourceId, tags] of saved) next[sourceId] = tags;
        return next;
      });
      silentRefresh();
    });
  };

  const handleBulkStatus = (status: ReadingStatus): void => {
    const ids = checkedIdsInOrder(checked, displayRows);
    const saved = new Map<string, ReadingStatus>();

    void runBulk('status', ids, async (id) => {
      const stored = await setReadingStatus(id, status, { manual: true });
      saved.set(id, stored.readingStatus);
      return 'ok';
    }).then(() => {
      if (saved.size === 0) return;
      setReadingOverlay((previous) => {
        const next = { ...previous };
        for (const [sourceId, stored] of saved) next[sourceId] = stored;
        return next;
      });
      silentRefresh();
    });
  };

  const handleBulkDelete = (): void => {
    const ids = checkedIdsInOrder(checked, displayRows);
    const deleted = new Set(ids);

    void runBulk('delete', ids, async (id) => {
      await deleteSource(id);
      return 'ok';
    }).then(() => {
      setChecked((previous) => setCheckedIds(previous, ids, false));
      for (const id of ids) {
        clearDraft(metadataDrafts.current, id);
        tagDrafts.current.delete(id);
      }
      setReadingOverlay((previous) => {
        const next = { ...previous };
        for (const id of ids) delete next[id];
        return next;
      });
      // The checked set is empty, so the bar unmounts: hand the keyboard back
      // to the first paper that survived, still in the list region.
      const nextRow = displayRows.find((row) => !deleted.has(row.id));
      setSelectedId(nextRow?.id ?? null);
      silentRefresh();
      scrollRef.current?.focus();
    });
  };

  // The table's rows are the real list on desktop; the in-memory count only
  // describes the browser session, so the wording follows the data source.
  const scopeCount = isDesktop ? displayRows.length : scopedSources.length;
  const scopeLabel = isDesktop
    ? activeProject === undefined
      ? 'in the library'
      : `in ${activeProject.name}`
    : 'in this session';

  const handleListKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (isEditableTarget(event.target)) return;

    // Every key acts on the focused row first, so a list with no selection (after
    // Escape or the inspector's ✕) still answers to Enter, `o`, `x` and j/k.
    const command = libraryCommand({
      key: event.key,
      focusedRowId: focusedRowId(event.target),
      selectedId,
      controlFocused: isListControlTarget(event.target),
    });

    if (command.kind === 'move') {
      event.preventDefault();
      const current = displayRows.findIndex((row) => row.id === command.from);
      const nextIndex = nextRowIndex(current, command.delta, displayRows.length);
      const next = displayRows[nextIndex];
      if (next !== undefined) {
        if (next.id !== selectedId) pendingRowFocus.current = next.id;
        setSelectedId(next.id);
        revealRow(nextIndex);
      }
      return;
    }

    // `x` checks the focused row for a bulk action without touching the
    // inspector selection, so j/k then x can build a set from the keyboard.
    if (command.kind === 'check') {
      event.preventDefault();
      toggleChecked(command.id);
      return;
    }

    if (command.kind === 'open') {
      event.preventDefault();
      // Settle the view write first: it must not fire while the reader loads.
      flushViewWrite();
      navigate(`/reader/${command.id}`);
    }
  };

  return (
    <div className="page" {...pageDropProps}>
      <div className="page__head">
        <div className="page__head-main">
          <h1 className="page__title">Library</h1>
          <p className="page__sub">
            <span className="meta-line">
              <span>{displayRows.length} shown</span>{' '}
              <span>
                {scopeCount} {scopeLabel}
              </span>{' '}
              <span>all data is local</span>
              {activeProject === undefined || isDesktop ? null : <span>{activeProject.name}</span>}
            </span>
          </p>
        </div>
        <div className="page__actions">
          <button
            type="button"
            className="btn library-filters-toggle"
            aria-expanded={filtersOpen}
            aria-controls="library-filters"
            onClick={() => setFiltersOpen((open) => !open)}
          >
            Projects and filters
          </button>
          <button
            type="button"
            className="btn"
            onClick={handleFindDuplicates}
            disabled={duplicateBusy}
            title="Scan the library for papers that share a DOI or identical file bytes"
          >
            {duplicateBusy ? 'Scanning…' : 'Find duplicates'}
          </button>
          <button ref={exportTrigger} type="button" className="btn" onClick={openExport}>
            Export
          </button>
          <ImportButton onOpen={() => openImport()} triggerRef={importTrigger} />
        </div>
      </div>

      <div className="page__body">
        {notice !== null ? (
          <div className="library-notice" role="status" aria-live="polite">
            {notice}
          </div>
        ) : null}
        {listError !== null ? (
          <div className="library-notice" role="alert">
            {listError}{' '}
            <button
              type="button"
              className="btn btn--sm"
              onClick={() => setReloadToken((token) => token + 1)}
            >
              Retry
            </button>
          </div>
        ) : null}
        {membershipFailed ? (
          <div className="library-notice" role="alert">
            This project&apos;s papers could not be loaded.{' '}
            <button type="button" className="btn btn--sm" onClick={() => void refreshProjects()}>
              Retry
            </button>
          </div>
        ) : null}

        <div className="library-toolbar">
          <div className="chip-row" role="group" aria-label="Filter sources by reading status">
            {FILTERS.map((item) => (
              <button
                key={item.id}
                type="button"
                className={statusFilter === item.id ? 'chip chip--active' : 'chip'}
                aria-pressed={statusFilter === item.id}
                onClick={() => setStatusFilter(item.id)}
              >
                {item.label}
              </button>
            ))}
          </div>

          {availableTags.length > 0 || tagFilter !== null ? (
            <div className="chip-row" role="group" aria-label="Filter by tag">
              <span className="field__hint">Tags</span>
              {tagChips.map((tag) => (
                <button
                  key={tag}
                  type="button"
                  className={tagFilter === tag ? 'chip chip--active' : 'chip'}
                  aria-pressed={tagFilter === tag}
                  onClick={() => setTagFilter(tagFilter === tag ? null : tag)}
                >
                  {tag}
                </button>
              ))}
              {tagFilter === null ? null : (
                <button type="button" className="chip" onClick={() => setTagFilter(null)}>
                  Clear
                </button>
              )}
            </div>
          ) : null}

          <div className="form-row" style={{ marginLeft: 'auto', gap: 6 }}>
            <label className="field__hint" htmlFor="library-sort">
              Sort
            </label>
            <select
              id="library-sort"
              className="input"
              value={sort}
              onChange={(event) => handleSortChange(event.target.value as LibrarySort)}
            >
              <option value="added">Added (newest)</option>
              <option value="title">Title (A–Z)</option>
              <option value="year">Year (newest)</option>
              <option value="lastRead">Last read (newest)</option>
            </select>
          </div>

          <form className="doi-form" onSubmit={handleAddByDoi}>
            <input
              className="input"
              value={doi}
              onChange={(event) => {
                setDoi(event.target.value);
                if (doiProblem !== null) {
                  setDoiProblem(null);
                  setDoiRetry(null);
                }
              }}
              placeholder="Add by DOI / arXiv"
              aria-label="Add by DOI or arXiv identifier"
              aria-invalid={doiProblem?.kind === 'invalid' || undefined}
              disabled={doiBusy}
            />
            <button type="submit" className="btn" disabled={doi.trim().length === 0 || doiBusy}>
              <PlusIcon size={14} />
              {doiBusy ? 'Adding…' : 'Add'}
            </button>
          </form>

          {doiProjectOptions.length > 0 ? (
            <label className="doi-target">
              <span className="field__hint doi-target__label">Add to</span>
              <select
                className="input doi-target__select"
                value={doiTarget}
                onChange={(event) => setDoiTarget(event.target.value)}
                aria-label="Project to add the paper to"
                title="Project to add the paper to"
                disabled={doiBusy}
              >
                <option value="none">No project</option>
                {doiProjectOptions.map((project) => (
                  <option key={project.id} value={project.id}>
                    {project.name}
                  </option>
                ))}
              </select>
            </label>
          ) : null}

          {doiProblem === null ? null : (
            <div className="field__hint" role="alert" style={{ flexBasis: '100%', margin: 0 }}>
              {doiProblem.message}{' '}
              {doiProblem.retry && doiRetry !== null ? (
                <button
                  type="button"
                  className="btn btn--sm"
                  onClick={() =>
                    importByIdentifier(doiRetry, filingTargetId(activeProjectId, doiTarget))
                  }
                  disabled={doiBusy}
                >
                  Retry
                </button>
              ) : null}
            </div>
          )}
        </div>

        <div className="library-layout">
          <div
            id="library-filters"
            className="card library-sidebar"
            data-open={filtersOpen ? 'true' : 'false'}
          >
            <div className="library-sidebar__block">
              <ProjectSelect />
            </div>
          </div>

          <div className="library-main">
            {checkedRows.length > 0 ? (
              <BulkActionBar
                count={checkedRows.length}
                busy={bulkBusy}
                deleteDisabledReason={isDesktop ? null : SOURCE_DELETE_NEEDS_DESKTOP_MESSAGE}
                outcome={bulkOutcome}
                onAddTag={handleBulkAddTag}
                onSetStatus={handleBulkStatus}
                onDelete={handleBulkDelete}
                onClear={clearChecked}
              />
            ) : null}
            <div className="table-wrap">
              <div
                ref={scrollRef}
                className="library-table__scroll"
                role="region"
                aria-label="Paper list. Use j and k to move, Enter to open, x to check a row for bulk actions."
                tabIndex={0}
                onScroll={(event) => {
                  const next = event.currentTarget.scrollTop;
                  // Only offsets that move the mounted window are stored, so a
                  // scroll pixel inside one window re-renders nothing.
                  setScrollTop((previous) =>
                    settledRowScrollTop({
                      previous,
                      next,
                      viewportHeight,
                      rowHeight: LIBRARY_ROW_HEIGHT,
                      total: displayRows.length,
                      overscan: LIBRARY_OVERSCAN,
                    }),
                  );
                }}
                onKeyDown={handleListKeyDown}
              >
                <table className="table library-table">
                  <thead>
                    <tr>
                      <th scope="col" className="library-table__col--select">
                        <input
                          ref={selectAllRef}
                          type="checkbox"
                          className="library-table__check"
                          aria-label={`Select all ${displayRows.length} papers in the list`}
                          checked={allChecked}
                          disabled={displayRows.length === 0}
                          onChange={toggleAllChecked}
                        />
                      </th>
                      <th scope="col" className="library-table__col--title">
                        Title
                      </th>
                      <th scope="col" className="library-table__col--authors">
                        Authors
                      </th>
                      <th scope="col" className="library-table__col--year">
                        Year
                      </th>
                      <th scope="col" className="library-table__col--venue">
                        Venue
                      </th>
                      <th scope="col" className="library-table__col--status">
                        Status
                      </th>
                      <th scope="col" className="library-table__col--tags">
                        Tags
                      </th>
                      <th scope="col" className="library-table__col--metadata">
                        Actions
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {showSkeleton ? (
                      <LibrarySkeletonRows count={skeletonRowCount(viewportHeight)} />
                    ) : (
                      <>
                        {topSpacer > 0 ? (
                          <tr aria-hidden="true" style={{ height: topSpacer }}>
                            <td colSpan={8} style={{ padding: 0, border: 0 }} />
                          </tr>
                        ) : null}
                        {windowRows.map((row) => (
                          <PaperRow
                            key={row.id}
                            row={row}
                            selected={selectedId === row.id}
                            tabbable={row.id === tabbableRowId}
                            checked={checked.has(row.id)}
                            onSelect={setSelectedId}
                            onEdit={handleRowEdit}
                            onToggleChecked={toggleChecked}
                            projectScoped={activeProjectId !== null}
                            onBeforeOpen={flushViewWrite}
                          />
                        ))}
                        {bottomSpacer > 0 ? (
                          <tr aria-hidden="true" style={{ height: bottomSpacer }}>
                            <td colSpan={8} style={{ padding: 0, border: 0 }} />
                          </tr>
                        ) : null}
                      </>
                    )}
                  </tbody>
                </table>
              </div>
              {showSkeleton ? (
                <p className="sr-only" role="status" aria-live="polite">
                  Loading papers…
                </p>
              ) : null}
              {!showSkeleton &&
              !membershipFailed &&
              listState !== 'loading' &&
              listState !== 'failed' &&
              displayRows.length === 0 ? (
                activeProject !== undefined && activeProject.sourceCount === 0 ? (
                  <div className="empty" role="status">
                    <p>No papers in “{activeProject.name}” yet.</p>
                    <p className="field__hint">
                      Import a PDF, or switch to All projects and use Add to another project on an
                      existing paper.
                    </p>
                    <div
                      className="form-row"
                      style={{ justifyContent: 'center', gap: 8, marginTop: 8 }}
                    >
                      <ImportButton onOpen={() => openImport()} />
                    </div>
                  </div>
                ) : firstRun ? (
                  <div className="empty" role="status">
                    <p>No papers yet.</p>
                    <p className="field__hint">
                      Importing a PDF starts the library: its text is extracted on this machine,
                      then you can read, annotate, cite and file it into a project.
                    </p>
                    <div
                      className="form-row"
                      style={{ justifyContent: 'center', gap: 8, marginTop: 8 }}
                    >
                      <ImportButton onOpen={() => openImport()} />
                    </div>
                  </div>
                ) : (
                  <div className="empty">No sources match this filter yet.</div>
                )
              ) : null}
            </div>
          </div>

          <aside
            ref={inspectorRef}
            className="library-inspector"
            aria-label="Metadata inspector"
            tabIndex={-1}
          >
            {selected === undefined || selectedCsl === null ? (
              <div className="card" style={{ padding: 16 }}>
                <p className="eyebrow">Inspector</p>
                <p className="field__hint">
                  Select a paper&apos;s metadata button to inspect and edit it.
                </p>
              </div>
            ) : (
              <div className="card" style={{ padding: 16, display: 'grid', gap: 14 }}>
                <div>
                  <div className="library-inspector__head">
                    <p className="eyebrow" style={{ margin: 0 }}>
                      Inspector
                    </p>
                    <button
                      type="button"
                      className="btn btn--ghost btn--sm library-inspector__close"
                      aria-label="Close the inspector"
                      title="Close the inspector (Esc)"
                      onClick={closeInspector}
                    >
                      ✕
                    </button>
                  </div>
                  <p
                    className="library-inspector__title"
                    title={selected.title}
                    style={{ margin: '4px 0', fontWeight: 600 }}
                  >
                    {selected.title}
                  </p>
                  <dl
                    style={{
                      display: 'grid',
                      gridTemplateColumns: 'auto 1fr',
                      gap: '4px 10px',
                      margin: 0,
                      fontSize: 12,
                    }}
                  >
                    <dt className="field__label">Authors</dt>
                    <dd style={{ margin: 0 }}>{authorLine(selected.authors)}</dd>
                    <dt className="field__label">Year</dt>
                    <dd style={{ margin: 0 }}>{selected.year ?? '—'}</dd>
                    <dt className="field__label">Status</dt>
                    <dd style={{ margin: 0 }}>{STATUS_LABELS[selectedStatus]}</dd>
                  </dl>
                </div>

                <div>
                  <p className="field__label" id="reading-status-label">
                    Reading status
                  </p>
                  <ReadingStatusControl
                    status={selectedStatus}
                    onChange={handleSetReadingStatus}
                    disabled={statusBusy}
                  />
                  {statusNotice === null ? null : (
                    <p className="field__hint" role="status">
                      {statusNotice}
                    </p>
                  )}
                </div>

                <MetadataForm
                  key={selected.id}
                  sourceId={selected.id}
                  initialCsl={selectedCsl}
                  initialDraft={selectedMetadataDraft}
                  onDraftChange={handleMetadataDraft}
                  metadataIncomplete={
                    selectedRow?.metadataIncomplete ?? !metadataComplete(selectedCsl)
                  }
                  onSaved={handleSaved}
                />

                <div style={{ borderTop: '1px solid var(--line)', paddingTop: 12 }}>
                  <TagEditor
                    key={`tags-${selected.id}`}
                    sourceId={selected.id}
                    initialTags={selectedTags}
                    initialDraft={selectedTagDraft}
                    onDraftChange={(value) => tagDrafts.current.set(selected.id, value)}
                    onSaved={handleTagsSaved}
                  />
                </div>

                <div style={{ borderTop: '1px solid var(--line)', paddingTop: 12 }}>
                  <p className="field__label">Projects</p>
                  <AddToProjectButton
                    key={`projects-${selected.id}`}
                    sourceId={selected.id}
                    label={`Add ${selected.title} to a project`}
                    triggerText={
                      activeProjectId === null ? 'Add to project' : 'Add to another project'
                    }
                    showCount
                    onAdded={() => setReloadToken((token) => token + 1)}
                  />
                </div>

                <div style={{ borderTop: '1px solid var(--line)', paddingTop: 12 }}>
                  <BacklinksPanel key={`backlinks-${selected.id}`} sourceId={selected.id} />
                </div>

                <div style={{ borderTop: '1px solid var(--line)', paddingTop: 12 }}>
                  <p className="field__label">Delete paper</p>
                  {deleteConfirming ? (
                    <div style={{ display: 'grid', gap: 8 }}>
                      <p className="field__hint" style={{ margin: 0 }}>
                        Delete “{selected.title}”? Its notes and briefs stay; the PDF stays on disk.
                      </p>
                      <div className="form-row" style={{ gap: 8, flexWrap: 'wrap' }}>
                        <button
                          type="button"
                          className="btn btn--sm"
                          style={{ borderColor: 'var(--danger)', color: 'var(--danger)' }}
                          onClick={handleDelete}
                          disabled={deleteBusy}
                        >
                          {deleteBusy ? 'Deleting…' : 'Delete paper'}
                        </button>
                        <button
                          type="button"
                          className="btn btn--sm"
                          onClick={() => {
                            setDeleteConfirming(false);
                            setDeleteError(null);
                          }}
                          disabled={deleteBusy}
                        >
                          Cancel
                        </button>
                      </div>
                    </div>
                  ) : (
                    <button
                      type="button"
                      className="btn btn--sm"
                      style={{ color: 'var(--danger)' }}
                      onClick={() => {
                        setDeleteError(null);
                        setDeleteConfirming(true);
                      }}
                    >
                      Delete…
                    </button>
                  )}
                  {deleteError === null ? null : (
                    <p className="field__hint" role="alert" style={{ color: 'var(--danger)' }}>
                      {deleteError}
                    </p>
                  )}
                </div>
              </div>
            )}
          </aside>
        </div>
      </div>

      {exportOpen ? (
        <ExportDialog
          sources={exportSources}
          notes={notes}
          selectedIds={exportSelection(checked, displayRows, selectedId)}
          projectId={activeProjectId ?? undefined}
          notesStatus={notesStatus}
          notesError={notesError}
          onClose={closeExport}
        />
      ) : null}

      {importOpen ? (
        <ImportDialog
          initialPaths={droppedPaths}
          initialFiles={droppedFiles}
          initialSkipped={droppedSkipped}
          defaultProjectId={activeProjectId}
          onFinished={handleImportFinished}
          onProblem={(message) => setNotice(message)}
          onDuplicate={(sourceId) => {
            setDuplicateProject(null);
            setDuplicate({ kind: 'same-hash', sourceId });
          }}
          onOpen={(sourceId) => {
            closeImport();
            // Settle the view write first: it must not fire while the reader loads.
            flushViewWrite();
            navigate(`/reader/${sourceId}`);
          }}
          onClose={closeImport}
        />
      ) : null}

      {duplicate !== null ? (
        <DuplicateDialog
          key={duplicate.kind === 'group' ? duplicate.ids.join(':') : duplicate.sourceId}
          entry={duplicate}
          sources={dialogSources}
          onClose={() => setDuplicate(null)}
          onOpen={(sourceId) => {
            setDuplicate(null);
            // Settle the view write first: it must not fire while the reader loads.
            flushViewWrite();
            navigate(`/reader/${sourceId}`);
          }}
          onMerged={handleMerged}
          onLinked={() => refresh('PDF linked to the existing paper.')}
          project={duplicateProject}
          onAdded={() => setReloadToken((token) => token + 1)}
        />
      ) : null}
    </div>
  );
}
