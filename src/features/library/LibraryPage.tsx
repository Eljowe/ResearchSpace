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
import type { Source } from '../../lib/db/types';
import { describeError, errorLike } from '../../lib/errors';
import type { ReadingStatus } from '../../lib/readingStatus';
import {
  type ImportResult,
  type SourceListRow,
  type SourceMetadata,
} from '../../services/contracts';
import { isTauriRuntime } from '../../services/ipc';
import {
  listSources,
  readBrowserReadingStatus,
  setReadingStatus,
  type ListSourcesQuery,
} from '../../services/sources';
import { ExportDialog } from '../export/ExportDialog';
import { AddFromLibrary, AddToProjectButton } from '../projects/AddToProject';
import { ProjectSelect } from '../projects/ProjectSwitcher';
import { activeProjectOf, useProjects } from '../projects/projectStore';
import { BacklinksPanel } from './BacklinksPanel';
import Collections, { type CollectionFilter } from './Collections';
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
import {
  defaultKeepId,
  findDuplicateGroups,
  type DuplicateEntry,
  type DuplicateScanRow,
} from './mergeModel';
import { failureLabel, type ImportJob } from './importQueueModel';
import { listenForPdfDrops } from './pdfDrop';
import { distinctTags, normalizeTags } from './tagModel';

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

function newId(): string {
  return `src-${Math.random().toString(36).slice(2, 10)}`;
}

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

/** A list row as the inspector's form needs it, for the desktop path. */
function sourceFromRow(row: SourceListRow): Source {
  const authors = row.authors
    .split('; ')
    .map((name) => name.trim())
    .filter((name) => name.length > 0);

  return {
    id: row.id,
    title: row.title,
    authors,
    year: row.year,
    venue: row.container ?? '',
    status:
      row.readingStatus === 'read'
        ? 'read'
        : row.readingStatus === 'skimming'
          ? 'reading'
          : 'queued',
    tags: [...row.tags],
    kind: 'pdf',
    addedAt: row.addedAt,
    doi: null,
  };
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

export default function Library() {
  const navigate = useNavigate();
  const isDesktop = isTauriRuntime();
  const projects = useProjects();
  const activeProject = activeProjectOf(projects);
  const activeProjectId = projects.activeId;
  const [sources, setSources] = useState<Source[]>(() => repository.listSources());
  const [statusFilter, setStatusFilter] = useState<FilterId>('all');
  const [doi, setDoi] = useState('');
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
  });

  // Reading status is written through `services/sources`; the overlay is what
  // the browser list re-renders from, and the desktop reload reads the DB.
  const [readingOverlay, setReadingOverlay] = useState<Record<string, ReadingStatus>>({});
  const [statusBusy, setStatusBusy] = useState(false);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);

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

  // Notes feed the cited-only scope; they are read fresh whenever the library
  // refreshes because the browser repository is the same store both screens use.
  const notes = useMemo(() => repository.listNotes(), [sources]);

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

  const refresh = (message: string | null): void => {
    setSources(repository.listSources());
    setReloadToken((token) => token + 1);
    setNotice(message);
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
    const rows: DuplicateScanRow[] = liveSources.map((source) => ({
      id: source.id,
      title: source.title,
      doi: source.doi ?? null,
    }));
    const [group] = findDuplicateGroups(rows);
    if (group === undefined) {
      setNotice('No duplicate DOIs in the library. Papers need saved metadata to compare.');
      return;
    }

    setDuplicate({
      kind: 'group',
      doi: group.doi,
      ids: group.rows.map((row) => row.id),
      keepId: defaultKeepId(group),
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

  const handleAddByDoi = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    const value = doi.trim();
    if (value.length === 0) return;

    const isArxiv = /arxiv/i.test(value) || /^\d{4}\.\d{4,5}/.test(value);
    repository.addSource({
      id: newId(),
      title: `Queued: ${value}`,
      authors: ['Metadata lookup pending'],
      year: null,
      venue: isArxiv ? 'arXiv' : 'DOI import',
      status: 'queued',
      tags: [isArxiv ? 'arxiv' : 'doi', 'queued'],
      kind: isArxiv ? 'arxiv' : 'doi',
      addedAt: new Date().toISOString(),
      progress: 0,
      doi: isArxiv ? null : value,
    });
    setDoi('');
    refresh(`Queued ${value}. Metadata lookup is stubbed in the browser build.`);
  };

  const handleSortChange = (next: LibrarySort): void => {
    setSort(next);
    setOrder(defaultSortOrder(next));
  };

  const handleSetReadingStatus = (next: ReadingStatus): void => {
    if (selected === undefined || statusBusy) return;

    setStatusBusy(true);
    void setReadingStatus(selected.id, next)
      .then((saved) => {
        setReadingOverlay((previous) => ({
          ...previous,
          [saved.sourceId]: saved.readingStatus,
        }));
        setReloadToken((token) => token + 1);
        setStatusNotice(
          saved.readingStatus === next
            ? `Reading status set to ${STATUS_LABELS[saved.readingStatus]}.`
            : `Kept ${STATUS_LABELS[saved.readingStatus]}: reading status never downgrades.`,
        );
      })
      .catch((caught: unknown) => {
        setStatusNotice(errorText(caught));
      })
      .finally(() => {
        setStatusBusy(false);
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
          <p className="eyebrow">Library</p>
          <h1 className="page__title">Sources</h1>
          <p className="page__sub">
            {displayRows.length} shown · {scopedSources.length} in this session · all data is local
            {activeProject === undefined ? '' : ` · ${activeProject.name}`}
          </p>
        </div>
        <div className="page__actions">
          <button
            type="button"
            className="btn"
            onClick={handleFindDuplicates}
            title="Scan the current list for papers that share a DOI"
          >
            Find duplicates
          </button>
          <button
            ref={exportTrigger}
            type="button"
            className="btn"
            onClick={() => setExportOpen(true)}
          >
            Export
          </button>
          <ImportButton onOpen={() => openImport()} triggerRef={importTrigger} />
        </div>
      </div>

      <div className="page__body">
        {notice !== null ? <div className="library-notice">{notice}</div> : null}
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
              onChange={(event) => setDoi(event.target.value)}
              placeholder="Add by DOI / arXiv"
              aria-label="Add by DOI or arXiv identifier"
            />
            <button type="submit" className="btn" disabled={doi.trim().length === 0}>
              <PlusIcon size={14} />
              Add
            </button>
          </form>
        </div>

        <div style={{ display: 'flex', gap: 16, alignItems: 'flex-start', flexWrap: 'wrap' }}>
          <div className="card" style={{ flex: '0 1 230px', minWidth: 200, padding: 12 }}>
            <div style={{ marginBottom: 12 }}>
              <ProjectSelect />
            </div>
            <Collections
              totalSources={scopedSources.length}
              projectId={activeProjectId}
              onFilterChange={handleCollectionFilter}
            />
          </div>

          <div style={{ flex: '1 1 560px', minWidth: 0 }}>
            <div className="table-wrap">
              <div
                ref={scrollRef}
                role="region"
                aria-label="Paper list. Use j and k to move, Enter to open."
                tabIndex={0}
                onScroll={(event) => setScrollTop(event.currentTarget.scrollTop)}
                onKeyDown={handleListKeyDown}
                style={{ maxHeight: '70vh', overflowY: 'auto' }}
              >
                <table className="table">
                  <thead>
                    <tr>
                      <th style={{ width: '34%' }}>Title</th>
                      <th style={{ width: '15%' }}>Authors</th>
                      <th style={{ width: '6%' }}>Year</th>
                      <th style={{ width: '15%' }}>Venue</th>
                      <th style={{ width: '9%' }}>Status</th>
                      <th style={{ width: '11%' }}>Tags</th>
                      <th style={{ width: '10%' }}>Metadata</th>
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
                activeProject !== undefined && activeProject.sourceCount === 0 ? (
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

          <aside
            aria-label="Metadata inspector"
            style={{ flex: '0 1 340px', width: 340, maxWidth: '100%' }}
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
                  <p className="eyebrow">Inspector</p>
                  <p style={{ margin: '4px 0', fontWeight: 600 }}>{selected.title}</p>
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
                  <BacklinksPanel key={`backlinks-${selected.id}`} sourceId={selected.id} />
                </div>
              </div>
            )}
          </aside>
        </div>
      </div>

      {exportOpen ? (
        <ExportDialog
          sources={sources}
          notes={notes}
          selectedIds={selectedId === null ? [] : [selectedId]}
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
          sources={liveSources}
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
