import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type FormEvent,
  type KeyboardEvent,
} from 'react';
import { useNavigate } from 'react-router-dom';
import { PlusIcon } from '../../components/Icons';
import { repository } from '../../db/memory';
import { metadataComplete } from '../../lib/csl/derive';
import type { CslItem, CslName } from '../../lib/csl/types';
import type { Note, Source } from '../../lib/db/types';
import { describeError, errorLike, errorMessage } from '../../lib/errors';
import type { ReadingStatus } from '../../lib/readingStatus';
import {
  type ImportResult,
  type SourceListRow,
  type SourceMetadata,
} from '../../services/contracts';
import { addCollectionItem, removeCollectionItem } from '../../services/collections';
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
import {
  deleteSource,
  listSources,
  readBrowserReadingStatus,
  setReadingStatus,
  type ListSourcesQuery,
} from '../../services/sources';
import {
  ExportDialog,
  type CollectionExportOption,
  type ExportNotesStatus,
} from '../export/ExportDialog';
import { sourceFromRow } from '../export/exportModel';
import { AddFromLibrary, AddToProjectButton } from '../projects/AddToProject';
import { ProjectSelect } from '../projects/ProjectSwitcher';
import { activeProjectOf, useProjects } from '../projects/projectStore';
import { BacklinksPanel } from './BacklinksPanel';
import Collections, { type CollectionFilter } from './Collections';
import { membershipIntent, membershipNotice, type MembershipIntent } from './collectionsModel';
import { DuplicateDialog } from './DuplicateDialog';
import ImportButton from './ImportButton';
import ImportDialog from './ImportDialog';
import MetadataForm from './MetadataForm';
import PaperRow, { ReadingStatusControl } from './PaperRow';
import TagEditor from './TagEditor';
import {
  buildLibraryRows,
  defaultSortOrder,
  filterLibraryRows,
  legacyReadingStatus,
  LIBRARY_OVERSCAN,
  LIBRARY_ROW_HEIGHT,
  nextRowIndex,
  sortLibraryRows,
  visibleRowRange,
  type LibrarySort,
  type LibrarySortOrder,
} from './libraryModel';
import { type DuplicateEntry } from './mergeModel';
import { failureLabel, type ImportJob } from './importQueueModel';
import { listenForPdfDrops } from './pdfDrop';
import { distinctTags, normalizeTags } from './tagModel';
import './library.css';

type FilterId = 'all' | ReadingStatus;
type ListState = 'idle' | 'loading' | 'ready' | 'failed';

const FILTERS: Array<{ id: FilterId; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'unread', label: 'Unread' },
  { id: 'skimming', label: 'Skimming' },
  { id: 'read', label: 'Read' },
];

const STATUS_LABELS: Record<ReadingStatus, string> = {
  unread: 'unread',
  skimming: 'skimming',
  read: 'read',
};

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

function errorText(caught: unknown): string {
  return describeError(caught);
}

/** Which inline state the Add-by-DOI form shows under the input. */
type AddProblemKind = 'invalid' | 'not-found' | 'network' | 'desktop';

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
  const isDesktop = isTauriRuntime();
  const projects = useProjects();
  const activeProject = activeProjectOf(projects);
  const activeProjectId = projects.activeId;
  const [sources, setSources] = useState<Source[]>(() => repository.listSources());
  const [statusFilter, setStatusFilter] = useState<FilterId>('all');
  const [doi, setDoi] = useState('');
  const [doiBusy, setDoiBusy] = useState(false);
  const [doiProblem, setDoiProblem] = useState<AddProblem | null>(null);
  const [doiRetry, setDoiRetry] = useState<BibliographicIdentifier | null>(null);
  const [duplicateBusy, setDuplicateBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [exportOpen, setExportOpen] = useState(false);
  const [duplicate, setDuplicate] = useState<DuplicateEntry | null>(null);
  // Rows merged into a keeper stay in the shared repository (it has no delete),
  // so the screen hides them for this session.
  const [mergedAway, setMergedAway] = useState<ReadonlySet<string>>(() => new Set());
  const exportTrigger = useRef<HTMLButtonElement>(null);

  // The import dialog owns the queue; the page only opens it and refreshes.
  const [importOpen, setImportOpen] = useState(false);
  const [droppedPaths, setDroppedPaths] = useState<readonly string[]>([]);
  const [droppedFiles, setDroppedFiles] = useState<readonly File[]>([]);
  const importTrigger = useRef<HTMLButtonElement>(null);

  // Tags are saved through `services/tags`; the overlay keeps the rows in step
  // with the last save without rewriting the shared in-memory repository.
  const [tagOverlay, setTagOverlay] = useState<Record<string, string[]>>({});
  const [tagFilter, setTagFilter] = useState<string | null>(null);
  const [collectionFilter, setCollectionFilter] = useState<CollectionFilter>({
    collectionId: null,
    sourceIds: null,
    collectionName: null,
    targetId: null,
    targetName: null,
    memberIds: new Set<string>(),
  });
  // Bumped by "Add papers": the sidebar returns to All papers but keeps its
  // filing target, so the next row click can still file a paper.
  const [showAllToken, setShowAllToken] = useState(0);

  // Membership writes go through `services/collections`; the revision makes the
  // panel reload its counts, and the row/inspector state follows the filter.
  const [collectionRevision, setCollectionRevision] = useState(0);
  const [membershipBusy, setMembershipBusy] = useState(false);
  const [membershipError, setMembershipError] = useState<string | null>(null);
  const [membershipRetry, setMembershipRetry] = useState<{
    sourceId: string;
    intent: MembershipIntent;
  } | null>(null);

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

  const [sort, setSort] = useState<LibrarySort>('added');
  const [order, setOrder] = useState<LibrarySortOrder>('desc');

  const [desktopRows, setDesktopRows] = useState<SourceListRow[] | null>(null);
  const [listState, setListState] = useState<ListState>('idle');
  const [listError, setListError] = useState<string | null>(null);
  const [reloadToken, setReloadToken] = useState(0);

  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(600);
  const scrollRef = useRef<HTMLDivElement>(null);

  const openImport = useCallback(
    (paths: readonly string[] = [], files: readonly File[] = []): void => {
      setDroppedPaths([...paths]);
      setDroppedFiles([...files]);
      setImportOpen(true);
    },
    [],
  );

  const closeImport = useCallback((): void => {
    setImportOpen(false);
    setDroppedPaths([]);
    setDroppedFiles([]);
    importTrigger.current?.focus();
  }, []);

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

  const scopedSources = useMemo(() => {
    if (activeProjectId === null || projects.activeMembers === null) return liveSources;
    return liveSources.filter((source) => projects.activeMembers?.has(source.id) === true);
  }, [liveSources, activeProjectId, projects.activeMembers]);

  const browserRows = useMemo(() => {
    const rows = buildLibraryRows(scopedSources, {
      readTags: tagsFor,
      readReadingStatus: statusFor,
    });

    return sortLibraryRows(
      filterLibraryRows(rows, {
        readingStatus: statusFilter === 'all' ? null : statusFilter,
        tag: tagFilter,
        memberIds: collectionFilter.sourceIds,
      }),
      sort,
      order,
    );
  }, [
    scopedSources,
    tagsFor,
    statusFor,
    statusFilter,
    tagFilter,
    collectionFilter.sourceIds,
    sort,
    order,
  ]);

  useEffect(() => {
    if (!isDesktop) return undefined;

    let cancelled = false;
    setListState('loading');

    const query: ListSourcesQuery = { sort, order, hiddenIds: mergedAway };
    if (statusFilter !== 'all') query.readingStatus = statusFilter;
    if (collectionFilter.collectionId !== null) query.collectionId = collectionFilter.collectionId;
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
    collectionFilter.collectionId,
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
      if (outcome.kind !== 'drop' || outcome.paths.length === 0) return;
      openImport(outcome.paths);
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

  const availableTags = useMemo(() => distinctTags(displayRows, (row) => row.tags), [displayRows]);

  // Keep an active filter on screen even when its last paper lost the tag, so
  // the row never becomes an invisible filter the user cannot clear.
  const tagChips = useMemo(() => {
    if (tagFilter === null || availableTags.includes(tagFilter)) return availableTags;
    return [...availableTags, tagFilter];
  }, [availableTags, tagFilter]);

  const handleCollectionFilter = useCallback((next: CollectionFilter): void => {
    setCollectionFilter(next);
  }, []);

  const handleTagsSaved = useCallback((sourceId: string, tags: string[]): void => {
    setTagOverlay((previous) => ({ ...previous, [sourceId]: tags }));
    setReloadToken((token) => token + 1);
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

  const exportCollection = useMemo<CollectionExportOption | null>(() => {
    const { collectionId, collectionName, sourceIds } = collectionFilter;
    if (collectionId === null || collectionName === null) return null;
    return {
      id: collectionId,
      name: collectionName,
      sourceIds: [...(sourceIds ?? [])],
    };
  }, [collectionFilter]);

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
  const selectedInCollection =
    selected === undefined ? false : collectionFilter.memberIds.has(selected.id);

  const refresh = (message: string | null): void => {
    setSources(repository.listSources());
    setReloadToken((token) => token + 1);
    setNotice(message);
  };

  const writeMembership = (sourceId: string, intent: MembershipIntent): void => {
    const { targetId, targetName, memberIds } = collectionFilter;
    if (targetId === null || targetName === null || membershipBusy) return;

    const before = memberIds.size;
    setMembershipBusy(true);
    setMembershipError(null);
    setMembershipRetry(null);
    setNotice(null);

    const write =
      intent === 'add'
        ? addCollectionItem(targetId, sourceId)
        : removeCollectionItem(targetId, sourceId);

    void write
      .then((result) => {
        setNotice(membershipNotice(intent, targetName, before, result.memberCount));
        setCollectionRevision((revision) => revision + 1);
        setReloadToken((token) => token + 1);
      })
      .catch((caught: unknown) => {
        setMembershipError(errorText(caught));
        setMembershipRetry({ sourceId, intent });
      })
      .finally(() => {
        setMembershipBusy(false);
      });
  };

  const handleToggleMembership = (sourceId: string): void => {
    writeMembership(sourceId, membershipIntent(collectionFilter.memberIds, sourceId));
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

    if (!isDesktop) {
      setNotice('Duplicate scan needs the desktop app.');
      return;
    }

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
        setDuplicate(duplicateEntry(group));
      })
      .catch((caught: unknown) => {
        setNotice(errorText(caught));
      })
      .finally(() => {
        setDuplicateBusy(false);
      });
  };

  const handleSaved = (source: SourceMetadata): void => {
    repository.updateSource(source.id, {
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
  // Importing the same DOI twice is not an error: the dialog offers to open or
  // merge the paper the library already holds.
  const importByIdentifier = (identifier: BibliographicIdentifier): void => {
    setDoiBusy(true);
    setDoiProblem(null);
    setDoiRetry(null);
    setNotice(null);

    const doi = identifier.kind === 'doi' ? identifier.value : undefined;

    void (async () => {
      const lookup = await lookupMetadata(identifier);

      if (doi !== undefined) {
        const status = await checkDuplicate({ doi });
        if (status.existingSourceId !== null) {
          setDoi('');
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
        setDuplicate({ kind: 'same-doi', sourceId: result.sourceId });
        return;
      }

      setDoi('');
      refresh(`Imported “${lookup.csl.title}”.`);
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

    importByIdentifier(identifier);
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
        setSelectedId(null);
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

    if (event.key === 'j' || event.key === 'k') {
      event.preventDefault();
      const current = displayRows.findIndex((row) => row.id === selectedId);
      const nextIndex = nextRowIndex(current, event.key === 'j' ? 1 : -1, displayRows.length);
      const next = displayRows[nextIndex];
      if (next !== undefined) {
        setSelectedId(next.id);
        revealRow(nextIndex);
      }
      return;
    }

    if ((event.key === 'Enter' || event.key === 'o') && selectedId !== null) {
      event.preventDefault();
      navigate(`/reader/${selectedId}`);
    }
  };

  return (
    <div className="page" {...pageDropProps}>
      <div className="page__head">
        <div className="page__head-main">
          <h1 className="page__title">Sources</h1>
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
        {notice !== null ? <div className="library-notice">{notice}</div> : null}
        {membershipError === null ? null : (
          <div className="library-notice" role="alert">
            {membershipError}{' '}
            {membershipRetry === null ? null : (
              <button
                type="button"
                className="btn btn--sm"
                onClick={() => writeMembership(membershipRetry.sourceId, membershipRetry.intent)}
                disabled={membershipBusy}
              >
                Retry
              </button>
            )}
          </div>
        )}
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

          {doiProblem === null ? null : (
            <div className="field__hint" role="alert" style={{ flexBasis: '100%', margin: 0 }}>
              {doiProblem.message}{' '}
              {doiProblem.retry && doiRetry !== null ? (
                <button
                  type="button"
                  className="btn btn--sm"
                  onClick={() => importByIdentifier(doiRetry)}
                  disabled={doiBusy}
                >
                  Retry
                </button>
              ) : null}
            </div>
          )}
        </div>

        <div className="library-layout">
          <div className="card library-sidebar">
            <div style={{ marginBottom: 12 }}>
              <ProjectSelect />
            </div>
            <Collections
              totalSources={isDesktop ? displayRows.length : scopedSources.length}
              projectId={activeProjectId}
              refreshToken={collectionRevision}
              showAllToken={showAllToken}
              onFilterChange={handleCollectionFilter}
            />
          </div>

          <div className="library-main">
            <div className="table-wrap">
              <div
                ref={scrollRef}
                className="library-table__scroll"
                role="region"
                aria-label="Paper list. Use j and k to move, Enter to open."
                tabIndex={0}
                onScroll={(event) => setScrollTop(event.currentTarget.scrollTop)}
                onKeyDown={handleListKeyDown}
              >
                <table className="table library-table">
                  <thead>
                    <tr>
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
                    {topSpacer > 0 ? (
                      <tr aria-hidden="true" style={{ height: topSpacer }}>
                        <td colSpan={7} style={{ padding: 0, border: 0 }} />
                      </tr>
                    ) : null}
                    {windowRows.map((row) => (
                      <PaperRow
                        key={row.id}
                        row={row}
                        selected={selectedId === row.id}
                        onSelect={setSelectedId}
                        collection={
                          collectionFilter.targetId === null || collectionFilter.targetName === null
                            ? null
                            : {
                                id: collectionFilter.targetId,
                                name: collectionFilter.targetName,
                                member: collectionFilter.memberIds.has(row.id),
                                busy: membershipBusy,
                                onToggle: handleToggleMembership,
                              }
                        }
                      />
                    ))}
                    {bottomSpacer > 0 ? (
                      <tr aria-hidden="true" style={{ height: bottomSpacer }}>
                        <td colSpan={7} style={{ padding: 0, border: 0 }} />
                      </tr>
                    ) : null}
                  </tbody>
                </table>
              </div>
              {listState === 'loading' && displayRows.length === 0 ? (
                <div className="empty">Loading papers…</div>
              ) : null}
              {listState !== 'loading' && displayRows.length === 0 ? (
                collectionFilter.collectionId !== null ? (
                  (collectionFilter.sourceIds?.size ?? 0) === 0 ? (
                    <div className="empty" role="status">
                      <p>
                        &ldquo;{collectionFilter.collectionName ?? 'This collection'}&rdquo; has no
                        papers yet.
                      </p>
                      <p className="field__hint">
                        Choose All papers to pick a paper, then file it with its collection control.
                      </p>
                      <button
                        type="button"
                        className="btn btn--sm"
                        onClick={() => setShowAllToken((token) => token + 1)}
                      >
                        Add papers
                      </button>
                    </div>
                  ) : (
                    <div className="empty">
                      No papers in this collection match the current filters.
                    </div>
                  )
                ) : activeProject !== undefined && activeProject.sourceCount === 0 ? (
                  <div className="empty" role="status">
                    <p>This project has no papers yet - import or add from the library.</p>
                    <div
                      className="form-row"
                      style={{ justifyContent: 'center', gap: 8, marginTop: 8 }}
                    >
                      <button type="button" className="btn btn--sm" onClick={() => openImport()}>
                        Import
                      </button>
                      <AddFromLibrary
                        projectId={activeProject.id}
                        projectName={activeProject.name}
                        onAdded={() => setReloadToken((token) => token + 1)}
                      />
                    </div>
                  </div>
                ) : (
                  <div className="empty">No sources match this filter yet.</div>
                )
              ) : null}
            </div>
          </div>

          <aside className="library-inspector" aria-label="Metadata inspector">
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
                  <p className="eyebrow">Inspector</p>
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
                    onSaved={handleTagsSaved}
                  />
                </div>

                <div style={{ borderTop: '1px solid var(--line)', paddingTop: 12 }}>
                  <p className="field__label">Projects</p>
                  <AddToProjectButton
                    key={`projects-${selected.id}`}
                    sourceId={selected.id}
                    label={`Add ${selected.title} to a project`}
                    showCount
                    onAdded={() => setReloadToken((token) => token + 1)}
                  />
                </div>

                <div style={{ borderTop: '1px solid var(--line)', paddingTop: 12 }}>
                  <p className="field__label">Collection</p>
                  {collectionFilter.targetId === null || collectionFilter.targetName === null ? (
                    <p className="field__hint">
                      Select a collection in the sidebar to file this paper.
                    </p>
                  ) : (
                    <div className="form-row" style={{ gap: 8, flexWrap: 'wrap' }}>
                      <button
                        type="button"
                        className="btn btn--sm"
                        aria-pressed={selectedInCollection}
                        disabled={membershipBusy}
                        onClick={() => handleToggleMembership(selected.id)}
                      >
                        {selectedInCollection
                          ? `Remove from ${collectionFilter.targetName}`
                          : `Add to ${collectionFilter.targetName}`}
                      </button>
                      <span className="field__hint" style={{ margin: 0, alignSelf: 'center' }}>
                        {selectedInCollection
                          ? `In ${collectionFilter.targetName}.`
                          : `Not in ${collectionFilter.targetName}.`}
                      </span>
                    </div>
                  )}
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
          selectedIds={selectedId === null ? [] : [selectedId]}
          collection={exportCollection}
          notesStatus={notesStatus}
          notesError={notesError}
          onClose={closeExport}
        />
      ) : null}

      {importOpen ? (
        <ImportDialog
          initialPaths={droppedPaths}
          initialFiles={droppedFiles}
          defaultProjectId={activeProjectId}
          onFinished={handleImportFinished}
          onProblem={(message) => setNotice(message)}
          onDuplicate={(sourceId) => setDuplicate({ kind: 'same-hash', sourceId })}
          onOpen={(sourceId) => {
            closeImport();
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
            navigate(`/reader/${sourceId}`);
          }}
          onMerged={handleMerged}
          onLinked={() => refresh('PDF linked to the existing paper.')}
        />
      ) : null}
    </div>
  );
}
