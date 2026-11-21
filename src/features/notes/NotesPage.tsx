import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { PlusIcon } from '../../components/Icons';
import { repository } from '../../db/memory';
import { citeKey } from '../../lib/csl/citeKey';
import type { CslItem } from '../../lib/csl/types';
import type { Source } from '../../lib/db/types';
import { describeError } from '../../lib/errors';
import { type NoteRecord } from '../../services/contracts';
import { createNote, deleteNote, listNotes } from '../../services/notes';
import { activeProjectOf, useProjects } from '../projects/projectStore';
import { NoteEditor } from './NoteEditor';
import type { CitationSource } from './citationPickerModel';
import './notes.css';

/** How long a deleted note can be brought back before the row is soft-deleted. */
const UNDO_WINDOW_MS = 5000;

function citationKeyFor(source: Source): string {
  const author = source.authors[0] ?? 'Unknown';
  const parts = author.split(' ').filter((part) => part.length > 0);
  const family = parts[parts.length - 1] ?? author;
  const given = parts.slice(0, -1).join(' ');

  const entry: CslItem = {
    type: 'article-journal',
    title: source.title,
    author: [{ family, given }],
    'container-title': source.venue,
  };
  if (source.year !== null) entry.issued = { year: source.year };

  return citeKey(entry);
}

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
  const [searchParams] = useSearchParams();
  const noteParam = searchParams.get('note');
  const projects = useProjects();
  const project = activeProjectOf(projects);
  const projectId = projects.activeId ?? undefined;

  const [notes, setNotes] = useState<NoteRecord[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [banner, setBanner] = useState<string | null>(null);
  const [undoNote, setUndoNote] = useState<NoteRecord | null>(null);

  const pendingDelete = useRef<{ id: string; timer: number } | null>(null);
  const notesRef = useRef<NoteRecord[]>([]);
  notesRef.current = notes;

  const sources = useMemo(() => repository.listSources(), []);
  const citationSources = useMemo<CitationSource[]>(
    () =>
      sources.map((source) => ({
        id: source.id,
        citeKey: citationKeyFor(source),
        title: source.title,
        authors: source.authors,
        year: source.year,
      })),
    [sources],
  );

  const active = notes.find((note) => note.id === activeId) ?? null;

  const load = useCallback(async (): Promise<void> => {
    setLoading(true);
    try {
      const loaded = await listNotes(projectId);
      setNotes(loaded);
      setActiveId((current) => {
        if (noteParam !== null && loaded.some((note) => note.id === noteParam)) return noteParam;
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
  }, [noteParam, projectId]);

  useEffect(() => {
    void load();
  }, [load]);

  // A later `?note=` navigation (from the library inspector or a reader rail)
  // preselects the note without forcing the list to reload.
  useEffect(() => {
    if (noteParam === null) return;
    if (notesRef.current.some((note) => note.id === noteParam)) setActiveId(noteParam);
  }, [noteParam]);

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

  const create = useCallback(async (): Promise<void> => {
    try {
      const created = await createNote(projectId === undefined ? {} : { projectId });
      setNotes((current) => [created, ...current]);
      setActiveId(created.id);
      setBanner(null);
    } catch (caught) {
      setBanner(errorText(caught));
    }
  }, [projectId]);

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
    setNotes(remaining);
    setActiveId((current) => (current === note.id ? (remaining[0]?.id ?? null) : current));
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

  return (
    <div className="notes">
      <aside className="notes__list" aria-label="Note list">
        <div className="notes__list-head">
          <div>
            <p className="eyebrow">Notes</p>
            <p className="page__sub">
              {project === undefined
                ? query.trim().length > 0
                  ? `${visibleNotes.length} of ${notes.length} ${notes.length === 1 ? 'note' : 'notes'}`
                  : notes.length === 1
                    ? '1 note'
                    : `${notes.length} notes`
                : `${project.name} · ${notes.length === 1 ? '1 note' : `${notes.length} notes`}`}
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
              type="button"
              className={note.id === activeId ? 'note-item note-item--active' : 'note-item'}
              aria-pressed={note.id === activeId}
              onClick={() => setActiveId(note.id)}
            >
              <div className="note-item__title">{noteTitle(note)}</div>
              <div className="note-item__meta">
                <span>{formatDate(note.updatedAt)}</span>
                <span aria-hidden="true">·</span>
                <span>{wordCount(note.body)} words</span>
              </div>
              <div className="note-item__snippet">{noteSnippet(note.body)}</div>
            </button>
          ))}
        </div>
      </aside>

      <section className="notes__editor" aria-label="Note editor">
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
          <div className="empty">
            <p>{loading ? 'Loading notes…' : 'No notes yet - create one.'}</p>
            {loading ? null : (
              <button type="button" className="btn btn--sm" onClick={() => void create()}>
                New note
              </button>
            )}
          </div>
        ) : (
          <NoteEditor
            key={active.id}
            note={active}
            sources={citationSources}
            onSaved={handleSaved}
            onDelete={requestDelete}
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
