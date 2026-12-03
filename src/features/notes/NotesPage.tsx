import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { namedDocumentTitle, useDocumentTitle } from '../../app/documentTitle';
import { useShellMode } from '../../app/useShellMode';
import { PlusIcon } from '../../components/Icons';
import { describeError } from '../../lib/errors';
import { type NoteRecord, type ProjectRecord } from '../../services/contracts';
import { createNote, deleteNote, getNote, listNotes } from '../../services/notes';
import { activeProjectOf, setActiveProject, useProjects } from '../projects/projectStore';
import { NoteEditor } from './NoteEditor';
import { loadCitationSources } from './api';
import { findNoteProject } from './noteProjects';
import type { CitationSource, CitationSourcesStatus } from './citationPickerModel';
import './notes.css';

/** How long a deleted note can be brought back before the row is soft-deleted. */
const UNDO_WINDOW_MS = 5000;

/** The drawer's target for the toggle's `aria-controls`. */
const LIST_ID = 'notes-list';

function formatDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

/** The list label: the stored or derived title, never an empty row. */
function noteTitle(note: NoteRecord): string {
  const title = (note.title ?? '').trim();
  return title.length > 0 ? title : 'Untitled note';
}

/** The first meaningful line of the body, without headings or citation markers. */
function noteSnippet(body: string): string {
  const line = body
    .split('\n')
    .map((part) =>
      part
        .replace(/^#+\s*/, '')
        .replace(/\[@[^\]]+\]/g, '')
        .trim(),
    )
    .find((part) => part.length > 0);
  if (line === undefined) return 'Empty note';
  return line.length > 90 ? `${line.slice(0, 89)}…` : line;
}

function wordCount(body: string): number {
  const trimmed = body.trim();
  return trimmed.length === 0 ? 0 : trimmed.split(/\s+/).length;
}

/** Newest first, with the id as a stable tiebreak; mirrors `list_notes`. */
function sortNotes(notes: NoteRecord[]): NoteRecord[] {
  return [...notes].sort((a, b) => {
    const byUpdated = b.updatedAt.localeCompare(a.updatedAt);
    return byUpdated !== 0 ? byUpdated : b.id.localeCompare(a.id);
  });
}

function errorText(caught: unknown): string {
  return describeError(caught);
}

export default function Notes() {
  const [searchParams, setSearchParams] = useSearchParams();
  const noteParam = searchParams.get('note');
  const projects = useProjects();
  const project = activeProjectOf(projects);
  const projectId = projects.activeId ?? undefined;

  const [notes, setNotes] = useState<NoteRecord[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  /** A `?note=` from another project, kept open with the project it belongs to. */
  const [filedElsewhere, setFiledElsewhere] = useState<{
    project: ProjectRecord;
    noteId: string;
  } | null>(null);
  const [query, setQuery] = useState('');
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [banner, setBanner] = useState<string | null>(null);
  const [undoNote, setUndoNote] = useState<NoteRecord | null>(null);

  // Below 900 the list is a drawer over the editor, so it starts closed: the
  // note is what a narrow window should show first. Wide windows ignore the
  // flag and keep the list as a column.
  const shellMode = useShellMode();
  const narrowList = shellMode === 'narrow' || shellMode === 'tight';
  const [listOpen, setListOpen] = useState(false);

  const pendingDelete = useRef<{ id: string; timer: number } | null>(null);
  const notesRef = useRef<NoteRecord[]>([]);
  notesRef.current = notes;
  // The list load reads the wanted id through a ref: a click only changes the
  // query param, and that must preselect the row rather than reload the list.
  const noteParamRef = useRef(noteParam);
  noteParamRef.current = noteParam;
  const noteButtonRefs = useRef(new Map<string, HTMLButtonElement>());

  const [citationSources, setCitationSources] = useState<CitationSource[]>([]);
  const [sourcesStatus, setSourcesStatus] = useState<CitationSourcesStatus>('loading');
  const [sourcesError, setSourcesError] = useState<string | null>(null);
  const [sourcesToken, setSourcesToken] = useState(0);

  const active = notes.find((note) => note.id === activeId) ?? null;

  // The window follows the note the editor shows. `active` is the saved row, so
  // an inline title edit renames the window when its autosave commits, not on
  // every keystroke; no open note keeps the route's "Notes" label.
  useDocumentTitle(namedDocumentTitle([active?.title], 'Notes'));

  // The picker, the unknown-key warning and the export must all read the real
  // library. The desktop path takes the stored cite key; the browser path
  // derives it once in `api.ts`.
  useEffect(() => {
    let cancelled = false;
    setSourcesStatus('loading');
    setSourcesError(null);

    loadCitationSources()
      .then((loaded) => {
        if (cancelled) return;
        setCitationSources(loaded);
        setSourcesStatus('ready');
      })
      .catch((caught: unknown) => {
        if (cancelled) return;
        setCitationSources([]);
        setSourcesStatus('failed');
        setSourcesError(errorText(caught));
      });

    return () => {
      cancelled = true;
    };
  }, [sourcesToken]);

  const retrySources = useCallback(() => setSourcesToken((token) => token + 1), []);

  /**
   * The project a note is filed in when the active project's list cannot show
   * it. Only a ready store can answer: while projects load the list is
   * unscoped, so the note is already present and there is nothing to look up.
   */
  const resolveFiledElsewhere = useCallback(
    async (noteId: string): Promise<ProjectRecord | null> => {
      if (projects.status !== 'ready' || projectId === undefined) return null;
      try {
        return await findNoteProject(noteId, projects.projects);
      } catch {
        // The active list is still usable; an unresolved note stays unopened.
        return null;
      }
    },
    [projectId, projects],
  );

  /** Opens a `?note=` that the active project's list does not carry. */
  const openFiledElsewhere = useCallback(
    async (noteId: string, baseNotes: NoteRecord[]): Promise<boolean> => {
      const project = await resolveFiledElsewhere(noteId);
      if (project === null) return false;
      try {
        const note = await getNote(noteId);
        setNotes(baseNotes.some((row) => row.id === note.id) ? baseNotes : [...baseNotes, note]);
        setActiveId(note.id);
        setFiledElsewhere({ project, noteId: note.id });
        return true;
      } catch {
        return false;
      }
    },
    [resolveFiledElsewhere],
  );

  const load = useCallback(async (): Promise<void> => {
    setLoading(true);
    try {
      const loaded = await listNotes(projectId);
      const wanted = noteParamRef.current;

      // A search hit or a reader rail can address a note filed in another
      // project. Open it there rather than dropping the selection; the notice
      // names the project and offers the switch.
      if (wanted !== null && !loaded.some((note) => note.id === wanted)) {
        if (await openFiledElsewhere(wanted, loaded)) {
          setLoadError(null);
          return;
        }
      }

      setNotes(loaded);
      setFiledElsewhere(null);
      setActiveId((current) => {
        if (wanted !== null) {
          return loaded.some((note) => note.id === wanted) ? wanted : null;
        }
        return current !== null && loaded.some((note) => note.id === current)
          ? current
          : (loaded[0]?.id ?? null);
      });
      setLoadError(null);
    } catch (caught) {
      setLoadError(errorText(caught));
    } finally {
      setLoading(false);
    }
  }, [openFiledElsewhere, projectId]);

  useEffect(() => {
    void load();
  }, [load]);

  // A later `?note=` navigation (from the library inspector or a reader rail)
  // preselects the note without forcing the list to reload. When it names a
  // note filed in another project, open it with the notice instead of ignoring
  // the param.
  useEffect(() => {
    if (noteParam === null || loading) return;
    if (notesRef.current.some((note) => note.id === noteParam)) {
      setActiveId(noteParam);
      setFiledElsewhere(null);
      return;
    }
    let cancelled = false;
    void openFiledElsewhere(noteParam, notesRef.current).then((opened) => {
      if (!cancelled && opened) setLoadError(null);
    });
    return () => {
      cancelled = true;
    };
  }, [noteParam, loading, openFiledElsewhere]);

  // A search hit and a library backlink both address a note as `?note=<id>`.
  // Once the list has rendered that row, scroll it into the pane and move
  // focus there so the opened note is reachable without another click. The
  // query param is the whole state, so a reload lands on the same note.
  useEffect(() => {
    if (loading || noteParam === null || activeId !== noteParam) return;
    const button = noteButtonRefs.current.get(noteParam);
    if (button === undefined) return;
    button.scrollIntoView({ block: 'nearest' });
    button.focus({ preventScroll: true });
  }, [activeId, loading, noteParam]);

  // The notes page scans the loaded list: title or body, case-insensitive. The
  // global search page is the FTS-backed path; this box stays a simple filter
  // so typing never waits on a command round-trip.
  const visibleNotes = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (needle.length === 0) return notes;
    return notes.filter(
      (note) =>
        noteTitle(note).toLowerCase().includes(needle) || note.body.toLowerCase().includes(needle),
    );
  }, [notes, query]);

  /** Mirrors the note the editor shows into `?note=`; null clears it. */
  const showNoteInUrl = useCallback(
    (id: string | null): void => {
      setSearchParams(id === null ? {} : { note: id }, { replace: true });
    },
    [setSearchParams],
  );

  const create = useCallback(async (): Promise<void> => {
    try {
      const created = await createNote(projectId === undefined ? {} : { projectId });
      setNotes((current) => [created, ...current]);
      setActiveId(created.id);
      setFiledElsewhere(null);
      setListOpen(false);
      setBanner(null);
      showNoteInUrl(created.id);
    } catch (caught) {
      setBanner(errorText(caught));
    }
  }, [projectId, showNoteInUrl]);

  const handleSaved = useCallback((saved: NoteRecord): void => {
    setNotes((current) => sortNotes(current.map((note) => (note.id === saved.id ? saved : note))));
  }, []);

  /** Writes the deferred soft delete; a failure reloads the real list. */
  const commitDelete = useCallback(
    async (id: string): Promise<void> => {
      try {
        await deleteNote(id);
      } catch (caught) {
        setBanner(errorText(caught));
        await load();
      }
    },
    [load],
  );

  const requestDelete = (note: NoteRecord): void => {
    const previous = pendingDelete.current;
    if (previous !== null) {
      // One undo window at a time: the older deletion is committed now.
      window.clearTimeout(previous.timer);
      pendingDelete.current = null;
      void commitDelete(previous.id);
    }

    const remaining = notes.filter((candidate) => candidate.id !== note.id);
    const nextActiveId = activeId === note.id ? (remaining[0]?.id ?? null) : activeId;
    setNotes(remaining);
    setActiveId(nextActiveId);
    if (nextActiveId !== activeId) showNoteInUrl(nextActiveId);
    if (filedElsewhere?.noteId === note.id) setFiledElsewhere(null);
    setBanner(null);
    setUndoNote(note);

    const timer = window.setTimeout(() => {
      pendingDelete.current = null;
      setUndoNote(null);
      void commitDelete(note.id);
    }, UNDO_WINDOW_MS);
    pendingDelete.current = { id: note.id, timer };
  };

  const undoDelete = (): void => {
    const pending = pendingDelete.current;
    if (pending === null) return;

    window.clearTimeout(pending.timer);
    pendingDelete.current = null;
    const restored = undoNote;
    setUndoNote(null);
    if (restored !== null) {
      setNotes((current) => sortNotes([...current, restored]));
      setActiveId(restored.id);
      showNoteInUrl(restored.id);
    }
  };

  // Leaving the screen commits a deletion whose undo window is still open.
  useEffect(
    () => () => {
      const pending = pendingDelete.current;
      if (pending === null) return;
      window.clearTimeout(pending.timer);
      pendingDelete.current = null;
      void deleteNote(pending.id);
    },
    [],
  );

  const switchToFiledProject = (): void => {
    if (filedElsewhere === null) return;
    void setActiveProject(filedElsewhere.project.id);
  };

  // Only the drawer form needs a toggle; above 900 the list is always a column,
  // so the control is not rendered at all rather than hidden.
  const listToggle = narrowList ? (
    <button
      type="button"
      className="btn btn--sm notes__list-toggle"
      aria-expanded={listOpen}
      aria-controls={LIST_ID}
      onClick={() => setListOpen((open) => !open)}
    >
      Notes list
    </button>
  ) : null;

  return (
    <div
      className="notes"
      onKeyDown={(event) => {
        if (event.key === 'Escape' && listOpen) setListOpen(false);
      }}
    >
      <aside
        id={LIST_ID}
        className={listOpen ? 'notes__list notes__list--open' : 'notes__list'}
        aria-label="Note list"
      >
        <div className="notes__list-head">
          <div>
            <h1 className="notes__list-title">Notes</h1>
            <p className="page__sub">
              {project === undefined
                ? query.trim().length > 0
                  ? `${visibleNotes.length} of ${notes.length} ${notes.length === 1 ? 'note' : 'notes'}`
                  : notes.length === 1
                    ? '1 note'
                    : `${notes.length} notes`
                : `${project.name}, ${notes.length === 1 ? '1 note' : `${notes.length} notes`}`}
            </p>
          </div>
          <button type="button" className="btn btn--sm" onClick={() => void create()}>
            <PlusIcon size={13} />
            New
          </button>
        </div>

        <div className="notes__search">
          <input
            className="input"
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Search notes…"
            aria-label="Search notes by title or body"
          />
        </div>

        <div className="notes__list-scroll">
          {loading ? <p className="notes__placeholder">Loading notes…</p> : null}

          {!loading && loadError !== null ? (
            <div className="notes__placeholder" role="alert">
              <p>Could not load notes ({loadError}).</p>
              <button type="button" className="btn btn--sm" onClick={() => void load()}>
                Retry
              </button>
            </div>
          ) : null}

          {!loading && loadError === null && notes.length === 0 ? (
            <div className="notes__placeholder">
              <p>No notes yet - create one.</p>
              <button type="button" className="btn btn--sm" onClick={() => void create()}>
                New note
              </button>
            </div>
          ) : null}

          {!loading && loadError === null && notes.length > 0 && visibleNotes.length === 0 ? (
            <div className="notes__placeholder">
              <p>{`No notes match “${query.trim()}”.`}</p>
              <button type="button" className="btn btn--sm" onClick={() => setQuery('')}>
                Clear search
              </button>
            </div>
          ) : null}

          {visibleNotes.map((note) => (
            <button
              key={note.id}
              ref={(element) => {
                if (element === null) noteButtonRefs.current.delete(note.id);
                else noteButtonRefs.current.set(note.id, element);
              }}
              data-note-id={note.id}
              type="button"
              className={note.id === activeId ? 'note-item note-item--active' : 'note-item'}
              aria-pressed={note.id === activeId}
              onClick={() => {
                setActiveId(note.id);
                setFiledElsewhere(null);
                // The query param is the opened note, so a reload of this URL
                // keeps the row even when it is not the newest in the list.
                setSearchParams({ note: note.id }, { replace: true });
                // In the drawer the list covers the editor, so choosing a note
                // reveals what was chosen.
                setListOpen(false);
              }}
            >
              <div className="note-item__title">{noteTitle(note)}</div>
              <div className="note-item__meta">
                <span className="meta-line">
                  <span>{formatDate(note.updatedAt)}</span>
                  <span>{wordCount(note.body)} words</span>
                </span>
              </div>
              <div className="note-item__snippet">{noteSnippet(note.body)}</div>
            </button>
          ))}
        </div>
      </aside>

      <section className="notes__editor" aria-label="Note editor">
        {filedElsewhere !== null ? (
          <div className="notes__filed-notice" role="status">
            <span>
              {`Filed in “${filedElsewhere.project.name}”`}
              {filedElsewhere.project.archivedAt === null ? '.' : ' (archived).'}
            </span>
            {filedElsewhere.project.archivedAt === null ? (
              <button type="button" className="btn btn--sm" onClick={switchToFiledProject}>
                {`Switch to “${filedElsewhere.project.name}”`}
              </button>
            ) : null}
            <button
              type="button"
              className="btn btn--sm btn--ghost"
              onClick={() => setFiledElsewhere(null)}
            >
              Dismiss
            </button>
          </div>
        ) : null}

        {banner !== null ? (
          <div className="note-editor__banner" role="alert">
            <span>{banner}</span>
            <button
              type="button"
              className="btn btn--sm btn--ghost"
              onClick={() => setBanner(null)}
            >
              Dismiss
            </button>
          </div>
        ) : null}

        {active === null ? (
          <>
            {listToggle === null ? null : (
              <div className="notes__editor-head">
                <div className="note-editor__actions">{listToggle}</div>
              </div>
            )}
            <div className="empty">
              <p>{loading ? 'Loading notes…' : 'No notes yet - create one.'}</p>
              {loading ? null : (
                <button type="button" className="btn btn--sm" onClick={() => void create()}>
                  New note
                </button>
              )}
            </div>
          </>
        ) : (
          <NoteEditor
            key={active.id}
            note={active}
            sources={citationSources}
            sourcesStatus={sourcesStatus}
            sourcesError={sourcesError}
            onRetrySources={retrySources}
            onSaved={handleSaved}
            onDelete={requestDelete}
            listToggle={listToggle}
          />
        )}
      </section>

      {undoNote !== null ? (
        <div className="notes__snackbar" role="status" aria-live="polite">
          <span>{`Deleted “${noteTitle(undoNote)}”.`}</span>
          <button type="button" className="btn btn--sm" onClick={undoDelete}>
            Undo
          </button>
        </div>
      ) : null}
    </div>
  );
}
