/**
 * The reader's notes margin: the notes that cite the open paper, plus a
 * composer and inline editors for free-form notes.
 *
 * Notes are ordinary notes. The composer creates one through `createNote`
 * (filed under the active project, like the Notes screen) and appends the
 * paper's `[@citeKey]` marker when the body does not already cite it, so
 * `syncNoteRefs` and `backlinksForSource` see the new row immediately. Editors
 * save through `updateNote` with the same 800 ms autosave and Ctrl+Enter
 * shortcut as `NoteEditor`.
 *
 * The selection-annotation composer in `SelectionToolbar` is a separate
 * surface: this panel is for free-form notes, not yellow highlights.
 */

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import type { NoteRefSource } from '../../lib/anchor/noteRef';
import { describeError } from '../../lib/errors';
import type { BacklinkRowRecord, NoteRecord } from '../../services/contracts';
import { backlinksForSource, loadNoteRefSources, syncNoteRefs } from '../../services/noteRefs';
import { createNote, listNotes, updateNote } from '../../services/notes';
import {
  MARGIN_AUTOSAVE_DELAY_MS,
  notesForSource,
  readerNotesStatus,
  validateComposer,
  withSourceMarker,
  type ReaderNoteRow,
} from './readerNotesModel';
import {
  clearReaderNoteDraft,
  hasReaderNoteDraft,
  readReaderNoteDraft,
  writeReaderNoteDraft,
} from './readerNoteDraft';
import {
  clearReaderComposerDraft,
  readReaderComposerDraft,
  writeReaderComposerDraft,
} from './readerComposerDraft';
import './reader-notes.css';

const SAVED_FLASH_MS = 1600;

type SaveStatus = 'idle' | 'dirty' | 'saving' | 'saved' | 'failed';

function statusLabel(status: SaveStatus): string {
  switch (status) {
    case 'dirty':
      return 'Unsaved changes';
    case 'saving':
      return 'Saving…';
    case 'saved':
      return 'Saved';
    case 'failed':
      return 'Not saved';
    case 'idle':
      return 'Saved';
  }
}

export interface ReaderNotesPanelProps {
  sourceId: string;
  /** The open paper's library fields; the composer cites it by key. */
  source: NoteRefSource | null;
  projectId: string | undefined;
  onClose: () => void;
  /** Lets the reader rail refresh its backlink count after a save. */
  onBacklinksChanged: () => void;
}

export function ReaderNotesPanel({
  sourceId,
  source,
  projectId,
  onClose,
  onBacklinksChanged,
}: ReaderNotesPanelProps) {
  const [backlinks, setBacklinks] = useState<BacklinkRowRecord[]>([]);
  const [notes, setNotes] = useState<NoteRecord[]>([]);
  const [sources, setSources] = useState<readonly NoteRefSource[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reloadToken, setReloadToken] = useState(0);

  const [composerOpen, setComposerOpen] = useState(true);
  const [composerTitle, setComposerTitle] = useState(
    () => readReaderComposerDraft(sourceId)?.title ?? '',
  );
  const [composerBody, setComposerBody] = useState(
    () => readReaderComposerDraft(sourceId)?.body ?? '',
  );
  const [composerHint, setComposerHint] = useState<string | null>(null);
  const [composerError, setComposerError] = useState<string | null>(null);
  const [composerSaving, setComposerSaving] = useState(false);
  const [expandedId, setExpandedId] = useState<string | null>(null);

  /**
   * The composer's newest text, readable after an awaited save. Typing while a
   * save is in flight must keep what was typed: the save only clears the fields
   * (and the draft) when they still hold the text it sent.
   */
  const composerLatest = useRef({ title: composerTitle, body: composerBody });
  useEffect(() => {
    composerLatest.current = { title: composerTitle, body: composerBody };
  }, [composerBody, composerTitle]);

  const titleRef = useRef<HTMLInputElement>(null);
  const focusComposerOnOpen = useRef(false);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setLoadError(null);

    Promise.all([backlinksForSource(sourceId), listNotes(), loadNoteRefSources()])
      .then(([links, loaded, loadedSources]) => {
        if (cancelled) return;
        setBacklinks(links);
        setNotes(loaded);
        setSources(loadedSources);
        setLoading(false);
      })
      .catch((caught: unknown) => {
        if (cancelled) return;
        setBacklinks([]);
        setNotes([]);
        setSources([]);
        setLoadError(describeError(caught));
        setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [reloadToken, sourceId]);

  // A draft belongs to the paper it was written on. Switching papers loads that
  // paper's own draft instead of clearing the composer, so nothing typed is lost
  // and nothing leaks onto the new source.
  const skipDraftWrite = useRef(false);
  useEffect(() => {
    // This commit still renders the previous paper's text; do not write it under
    // the new source's key. The next commit carries the loaded draft.
    skipDraftWrite.current = true;
    const draft = readReaderComposerDraft(sourceId);
    setExpandedId(null);
    setComposerTitle(draft?.title ?? '');
    setComposerBody(draft?.body ?? '');
    setComposerHint(null);
    setComposerError(null);
  }, [sourceId]);

  // Every keystroke updates this paper's draft; an empty composer removes it.
  useEffect(() => {
    if (skipDraftWrite.current) {
      skipDraftWrite.current = false;
      return;
    }
    writeReaderComposerDraft(sourceId, composerTitle, composerBody);
  }, [composerBody, composerTitle, sourceId]);

  useEffect(() => {
    if (!composerOpen || !focusComposerOnOpen.current) return;
    focusComposerOnOpen.current = false;
    titleRef.current?.focus();
  }, [composerOpen]);

  const rows = useMemo(() => notesForSource(backlinks, notes), [backlinks, notes]);
  const status = readerNotesStatus({ loading, error: loadError, count: rows.length });

  // The open paper must be in the reference sources even if the library list
  // arrived without it (or failed): otherwise the marker would not resolve.
  const refSources = useMemo<readonly NoteRefSource[]>(() => {
    if (source === null) return sources;
    return sources.some((candidate) => candidate.id === source.id) ? sources : [...sources, source];
  }, [source, sources]);

  const reload = useCallback(() => setReloadToken((token) => token + 1), []);

  // Refreshes the rows without the loading state, so an editor that is still
  // attached does not unmount (and flush) on every autosave.
  const refreshBacklinks = useCallback(() => {
    backlinksForSource(sourceId)
      .then((links) => setBacklinks(links))
      .catch(() => {
        // Keep the rows on screen; the rail owns the visible load error.
      });
  }, [sourceId]);

  const saveComposer = useCallback(async (): Promise<void> => {
    const validation = validateComposer({ title: composerTitle, body: composerBody });
    if (!validation.ok) {
      setComposerHint(validation.hint);
      setComposerError(null);
      return;
    }

    setComposerSaving(true);
    setComposerError(null);
    setComposerHint(null);

    const title = composerTitle.trim();
    const body = withSourceMarker(composerBody, source);

    try {
      const input: { title?: string; body: string; projectId?: string } = { body };
      if (title.length > 0) input.title = title;
      if (projectId !== undefined) input.projectId = projectId;

      const created = await createNote(input);
      try {
        await syncNoteRefs(created.id, body, refSources);
      } catch (caught: unknown) {
        setComposerError(
          `The note was saved, but its paper reference could not be updated. ${describeError(caught)}`,
        );
      }

      // Only the text this save sent may be cleared: typing during the await
      // leaves the composer (and its draft) alone.
      if (
        composerLatest.current.title === composerTitle &&
        composerLatest.current.body === composerBody
      ) {
        setComposerTitle('');
        setComposerBody('');
        clearReaderComposerDraft(sourceId);
      }
      setComposerHint(
        source === null
          ? 'Saved. This paper is not in the library, so the note could not be linked to it.'
          : 'Saved. It also appears on the Notes page.',
      );
      reload();
      onBacklinksChanged();
    } catch (caught: unknown) {
      setComposerError(describeError(caught));
    } finally {
      setComposerSaving(false);
    }
  }, [composerBody, composerTitle, onBacklinksChanged, projectId, refSources, reload, source]);

  const handleComposerKeyDown = (event: ReactKeyboardEvent<HTMLFormElement>): void => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      setComposerOpen(false);
      setComposerError(null);
      setComposerHint(null);
      return;
    }
    if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
      event.preventDefault();
      void saveComposer();
    }
  };

  const openComposer = (): void => {
    focusComposerOnOpen.current = true;
    setComposerOpen(true);
  };

  /** Throw the kept draft away; the composer starts empty again. */
  const discardComposer = (): void => {
    setComposerTitle('');
    setComposerBody('');
    setComposerHint(null);
    setComposerError(null);
    clearReaderComposerDraft(sourceId);
    titleRef.current?.focus();
  };

  const handleSaved = useCallback(
    (saved: NoteRecord): void => {
      setNotes((current) =>
        current.map((note) =>
          note.id === saved.id
            ? { ...note, title: saved.title, body: saved.body, updatedAt: saved.updatedAt }
            : note,
        ),
      );
      onBacklinksChanged();
    },
    [onBacklinksChanged],
  );

  return (
    <aside id="reader-notes" className="reader-notes" aria-label="Notes on this paper">
      <header className="reader-notes__head">
        <h2 className="reader-notes__title">Notes</h2>
        <span className="reader-notes__count">
          {status === 'ready' ? `${rows.length} on this paper` : 'This paper'}
        </span>
        <button
          type="button"
          className="btn btn--sm btn--ghost"
          onClick={onClose}
          aria-label="Close notes panel"
        >
          Close
        </button>
      </header>

      <div className="reader-notes__scroll">
        {composerOpen ? (
          <form
            className="reader-notes__composer"
            aria-label="New note on this paper"
            onSubmit={(event) => {
              event.preventDefault();
              void saveComposer();
            }}
            onKeyDown={handleComposerKeyDown}
          >
            <label className="sr-only" htmlFor="reader-notes-composer-title">
              Note title
            </label>
            <input
              id="reader-notes-composer-title"
              ref={titleRef}
              className="input reader-notes__title-input"
              value={composerTitle}
              onChange={(event) => setComposerTitle(event.target.value)}
              placeholder="Note title"
              autoComplete="off"
            />

            <label className="sr-only" htmlFor="reader-notes-composer-body">
              Note body, Markdown
            </label>
            <textarea
              id="reader-notes-composer-body"
              className="reader-notes__textarea"
              value={composerBody}
              onChange={(event) => setComposerBody(event.target.value)}
              placeholder="Write a note in Markdown. It will also appear on the Notes page."
              spellCheck
            />

            <div className="reader-notes__composer-actions">
              <button type="submit" className="btn btn--primary btn--sm" disabled={composerSaving}>
                {composerSaving ? 'Saving…' : 'Save note'}
              </button>
              <button
                type="button"
                className="btn btn--sm btn--ghost"
                onClick={discardComposer}
                disabled={
                  composerSaving || (composerTitle.length === 0 && composerBody.length === 0)
                }
              >
                Discard
              </button>
              <span className="field__hint">Ctrl+Enter saves</span>
            </div>

            <p className="field__hint">
              A draft is kept for this paper until you save or discard it.
            </p>

            {source === null ? (
              <p className="field__hint">
                This paper is not in the library, so a saved note will not be linked to it.
              </p>
            ) : null}

            {composerHint !== null ? (
              <p className="field__hint" role="status">
                {composerHint}
              </p>
            ) : null}

            {composerError !== null ? (
              <p className="reader-notes__error" role="alert">
                {composerError}
              </p>
            ) : null}
          </form>
        ) : (
          <button type="button" className="btn btn--sm reader-notes__write" onClick={openComposer}>
            Write a note
          </button>
        )}

        <section aria-label="Notes referencing this paper" className="reader-notes__list-wrap">
          {status === 'loading' ? <p className="field__hint">Loading notes…</p> : null}

          {status === 'failed' ? (
            <div role="alert">
              <p className="field__hint">Could not load notes ({loadError}).</p>
              <button type="button" className="btn btn--sm" onClick={reload}>
                Retry
              </button>
            </div>
          ) : null}

          {status === 'empty' ? (
            <p className="reader-notes__empty">
              No notes on this paper yet — write one here; it will also appear on the Notes page.
            </p>
          ) : null}

          {status === 'ready' ? (
            <ul className="reader-notes__list">
              {rows.map((row) => {
                const expanded = expandedId === row.noteId;
                return (
                  <li key={row.noteId} className="reader-notes__item">
                    <button
                      type="button"
                      className="reader-notes__row"
                      aria-expanded={expanded}
                      onClick={() => setExpandedId(expanded ? null : row.noteId)}
                    >
                      <span className="reader-notes__row-title">{row.title}</span>
                      <span className="reader-notes__row-snippet">{row.snippet}</span>
                      {hasReaderNoteDraft(row.noteId) ? (
                        <span className="reader-notes__draft-flag">Unsaved draft</span>
                      ) : null}
                    </button>
                    {expanded ? (
                      <ReaderNoteEditor
                        key={row.noteId}
                        note={row}
                        sources={refSources}
                        onSaved={handleSaved}
                        onRefsSynced={refreshBacklinks}
                        onClose={() => setExpandedId(null)}
                      />
                    ) : null}
                  </li>
                );
              })}
            </ul>
          ) : null}
        </section>
      </div>
    </aside>
  );
}

interface ReaderNoteEditorProps {
  note: ReaderNoteRow;
  sources: readonly NoteRefSource[];
  onSaved: (note: NoteRecord) => void;
  /** Silently refreshes the panel's backlink rows after a ref sync. */
  onRefsSynced: () => void;
  onClose: () => void;
}

/**
 * Inline editor for one margin note. Same contract as `NoteEditor`: a debounced
 * 800 ms save, Ctrl+Enter to flush, and a visible saved/failed state. Escape and
 * the Close button flush first, and unmounting the editor (closing the panel or
 * switching papers) also flushes the latest edit. Since a flush can fail after
 * the editor is gone, every edit is also kept as a per-note draft that a reopen
 * restores and retries (see `readerNoteDraft`).
 */
function ReaderNoteEditor({
  note,
  sources,
  onSaved,
  onRefsSynced,
  onClose,
}: ReaderNoteEditorProps) {
  /**
   * A draft an earlier save did not take: the panel closed (or the paper
   * switched) while the write failed, so the editor's unmount flush lost it.
   * The newest text wins over the stored note; reopening shows it, flags it and
   * retries the save. A draft identical to the stored note is stale and dropped.
   */
  const [mountedDraft] = useState(() => readReaderNoteDraft(note.noteId));
  const restored =
    mountedDraft !== null &&
    (mountedDraft.title !== note.rawTitle || mountedDraft.body !== note.body)
      ? mountedDraft
      : null;

  const [title, setTitle] = useState(restored?.title ?? note.rawTitle);
  const [body, setBody] = useState(restored?.body ?? note.body);
  const [status, setStatus] = useState<SaveStatus>(restored === null ? 'idle' : 'dirty');
  const [error, setError] = useState<string | null>(null);
  const [refsError, setRefsError] = useState<string | null>(null);

  const effectiveTitle = title.trim();
  const savedRef = useRef({ title: note.rawTitle.trim(), body: note.body });
  /** Latest field values, readable from click and unmount handlers. */
  const latestRef = useRef({
    title: restored?.title ?? note.rawTitle,
    body: restored?.body ?? note.body,
  });
  /** A save already sent for these values; guards against a duplicate flush. */
  const pendingRef = useRef<{ title: string; body: string } | null>(null);
  const sequence = useRef(0);
  const timerRef = useRef<number | null>(null);
  const onSavedRef = useRef(onSaved);
  onSavedRef.current = onSaved;

  // A stale draft equal to the stored note carries nothing to restore.
  useEffect(() => {
    if (mountedDraft !== null && restored === null) clearReaderNoteDraft(note.noteId);
  }, [mountedDraft, note.noteId, restored]);

  // Every keystroke updates this note's draft, so the text survives the editor
  // unmounting before its save resolves. Reverting to the stored text clears it.
  useEffect(() => {
    if (body === savedRef.current.body && title.trim() === savedRef.current.title) {
      clearReaderNoteDraft(note.noteId);
      return;
    }
    writeReaderNoteDraft(note.noteId, title, body);
  }, [body, note.noteId, title]);

  const persist = useCallback(
    async (nextTitle: string, nextBody: string, seq: number): Promise<boolean> => {
      pendingRef.current = { title: nextTitle, body: nextBody };
      setStatus('saving');
      try {
        const saved = await updateNote({ id: note.noteId, title: nextTitle, body: nextBody });
        if (seq !== sequence.current) return true;

        savedRef.current = { title: saved.title ?? '', body: saved.body };
        // Only the text this save sent may lose its draft; typing during the
        // await keeps the newer draft for the next save.
        if (latestRef.current.title.trim() === nextTitle && latestRef.current.body === nextBody) {
          clearReaderNoteDraft(note.noteId);
        }
        setError(null);
        setStatus('saved');
        onSavedRef.current(saved);

        try {
          await syncNoteRefs(note.noteId, nextBody, sources);
          if (seq !== sequence.current) return true;
          setRefsError(null);
          onRefsSynced();
        } catch (caught: unknown) {
          if (seq !== sequence.current) return true;
          setRefsError(describeError(caught));
        }
        return true;
      } catch (caught: unknown) {
        if (seq === sequence.current) {
          setError(describeError(caught));
          setStatus('failed');
        }
        return false;
      } finally {
        if (
          pendingRef.current !== null &&
          pendingRef.current.title === nextTitle &&
          pendingRef.current.body === nextBody
        ) {
          pendingRef.current = null;
        }
      }
    },
    [note.noteId, onRefsSynced, sources],
  );

  useEffect(() => {
    if (body === savedRef.current.body && effectiveTitle === savedRef.current.title) {
      return undefined;
    }

    setStatus('dirty');
    setError(null);
    const seq = sequence.current + 1;
    sequence.current = seq;

    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      void persist(effectiveTitle, body, seq);
    }, MARGIN_AUTOSAVE_DELAY_MS);

    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, [body, effectiveTitle, persist]);

  useEffect(() => {
    if (status !== 'saved') return undefined;
    const timer = window.setTimeout(() => setStatus('idle'), SAVED_FLASH_MS);
    return () => window.clearTimeout(timer);
  }, [status]);

  const saveNow = useCallback((): void => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    const latest = latestRef.current;
    const nextTitle = latest.title.trim();
    if (latest.body === savedRef.current.body && nextTitle === savedRef.current.title) return;
    sequence.current += 1;
    void persist(nextTitle, latest.body, sequence.current);
  }, [persist]);

  // Unmounting (Close, panel close, or a paper switch) flushes the latest edit.
  const persistRef = useRef(persist);
  persistRef.current = persist;
  useEffect(
    () => () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      const latest = latestRef.current;
      const nextTitle = latest.title.trim();
      if (latest.body === savedRef.current.body && nextTitle === savedRef.current.title) return;
      if (
        pendingRef.current !== null &&
        pendingRef.current.title === nextTitle &&
        pendingRef.current.body === latest.body
      ) {
        return;
      }
      sequence.current += 1;
      void persistRef.current(nextTitle, latest.body, sequence.current);
    },
    [],
  );

  /** Save, then collapse only once the save succeeded; a failure keeps the editor open. */
  const flushAndClose = useCallback(async (): Promise<void> => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    const latest = latestRef.current;
    const nextTitle = latest.title.trim();
    if (latest.body === savedRef.current.body && nextTitle === savedRef.current.title) {
      onClose();
      return;
    }
    sequence.current += 1;
    const saved = await persist(nextTitle, latest.body, sequence.current);
    if (saved) onClose();
  }, [onClose, persist]);

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      void flushAndClose();
      return;
    }
    if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
      event.preventDefault();
      saveNow();
    }
  };

  const titleId = `reader-note-title-${note.noteId}`;
  const bodyId = `reader-note-body-${note.noteId}`;

  return (
    <div className="reader-notes__editor" onKeyDown={handleKeyDown}>
      <div className="reader-notes__editor-head">
        <span className="reader-notes__save-state" aria-live="polite">
          {statusLabel(status)}
        </span>
        <button
          type="button"
          className="btn btn--sm btn--ghost"
          onClick={() => void flushAndClose()}
        >
          Close
        </button>
      </div>

      <label className="sr-only" htmlFor={titleId}>
        Note title
      </label>
      <input
        id={titleId}
        className="input reader-notes__title-input"
        value={title}
        onChange={(event) => {
          const value = event.target.value;
          setTitle(value);
          latestRef.current = { ...latestRef.current, title: value };
        }}
        placeholder="Note title"
        autoComplete="off"
      />

      <label className="sr-only" htmlFor={bodyId}>
        Note body, Markdown
      </label>
      <textarea
        id={bodyId}
        className="reader-notes__textarea"
        value={body}
        onChange={(event) => {
          const value = event.target.value;
          setBody(value);
          latestRef.current = { ...latestRef.current, body: value };
        }}
        placeholder="Write in Markdown."
        spellCheck
      />

      {restored !== null ? (
        <p className="field__hint" role="status">
          An unsaved draft was restored because an earlier save did not finish. It is saved again
          automatically; Retry appears if it fails.
        </p>
      ) : null}

      <p className="field__hint">
        Changes save {MARGIN_AUTOSAVE_DELAY_MS / 1000} s after you stop typing. Ctrl+Enter saves
        now.
      </p>

      {error !== null ? (
        <div className="reader-notes__error" role="alert">
          <span>{error}</span>
          <button type="button" className="btn btn--sm" onClick={saveNow}>
            Retry
          </button>
        </div>
      ) : null}

      {refsError !== null ? (
        <p className="reader-notes__error" role="alert">
          The note saved, but its paper reference could not be updated ({refsError}).
        </p>
      ) : null}
    </div>
  );
}
