import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { useNavigate, Link } from 'react-router-dom';
import { firstHeading, renderNotePreview } from '../../lib/markdown';
import { describeError } from '../../lib/errors';
import { truncateWords } from '../../lib/text/sentences';
import { IpcError, type NoteRecord, type NoteRefRecord } from '../../services/contracts';
import {
  describeExportError,
  runNoteExport,
  type NoteExportRunResult,
} from '../../services/export';
import { listNoteRefs, savePassageRef, syncNoteRefs } from '../../services/noteRefs';
import { updateNote } from '../../services/notes';
import { CitationPicker, type InsertMode } from './CitationPicker';
import {
  insertCitation,
  knownKeys,
  unknownKeys,
  type CitationSource,
  type CitationSourcesStatus,
} from './citationPickerModel';
import { groupNoteBacklinks, type NoteBacklinkGroup } from './backlinksModel';
import {
  classifyNoteDraft,
  clearNoteDraft,
  readNoteDraft,
  writeNoteDraft,
  type NoteDraft,
} from './noteDrafts';
import { registerPendingSave } from '../../services/pendingSaves';

/** Debounce before an edit is written; matches the UX autosave timing. */
const AUTOSAVE_DELAY_MS = 800;

/** How long the "Saved" confirmation stays highlighted. */
const SAVED_FLASH_MS = 1600;

type SaveStatus = 'idle' | 'dirty' | 'saving' | 'saved' | 'failed';

/** One note export at a time, from confirmation through the result strip. */
type ExportPhase =
  | { status: 'idle' }
  | { status: 'confirming' }
  | { status: 'running' }
  | { status: 'done'; result: NoteExportRunResult }
  | { status: 'failed'; code: string; message: string };

function statusLabel(status: SaveStatus, savedAt: string | null): string {
  switch (status) {
    case 'dirty':
      return 'Unsaved changes';
    case 'saving':
      return 'Saving…';
    case 'saved':
      return savedAt === null ? 'Saved' : `Saved ${savedAt}`;
    case 'failed':
      return 'Not saved';
    case 'idle':
      return 'Saved';
  }
}

/** Matches the export dialog's size units, without sharing a module. */
function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kilobytes = bytes / 1024;
  if (kilobytes < 1024) return `${kilobytes.toFixed(1)} KB`;
  return `${(kilobytes / 1024).toFixed(1)} MB`;
}

/** First author family name plus `et al.` for the backlink rows. */
function shortAuthors(authors: readonly string[]): string {
  const first = authors[0]?.trim();
  if (first === undefined || first.length === 0) return '';
  const family =
    first
      .split(/\s+/)
      .filter((part) => part.length > 0)
      .at(-1) ?? first;
  return authors.length > 1 ? `${family} et al.` : family;
}

interface NoteEditorProps {
  note: NoteRecord;
  sources: readonly CitationSource[];
  /** The library list is shared by the picker, export and ref reconciliation. */
  sourcesStatus: CitationSourcesStatus;
  sourcesError: string | null;
  onRetrySources: () => void;
  onSaved: (note: NoteRecord) => void;
  onDelete: (note: NoteRecord) => void;
  /** The narrow-window drawer toggle; `null` while the list is a column. */
  listToggle?: ReactNode;
}

/**
 * One note: title, Markdown body, preview, and autosave.
 *
 * The parent keys this component by note id, so every field starts from the
 * selected note. A save is debounced 800 ms; Ctrl+Enter flushes immediately.
 * While the title field is untouched the title follows the first `# Heading`
 * in the body, which is why the note can be written before it is named.
 */
export function NoteEditor({
  note,
  sources,
  sourcesStatus,
  sourcesError,
  onRetrySources,
  onSaved,
  onDelete,
  listToggle,
}: NoteEditorProps) {
  const navigate = useNavigate();
  const storedTitle = note.title ?? '';
  const citationsReady = sourcesStatus === 'ready';

  const [titleInput, setTitleInput] = useState(storedTitle);
  const [titleTouched, setTitleTouched] = useState(false);
  const [body, setBody] = useState(note.body);
  const [status, setStatus] = useState<SaveStatus>('idle');
  const [savedAt, setSavedAt] = useState<string | null>(null);
  const [error, setError] = useState<{ code: string; message: string } | null>(null);
  const [mode, setMode] = useState<'write' | 'preview'>('write');
  const [offeredDraft, setOfferedDraft] = useState<NoteDraft | null>(null);
  const [pendingCaret, setPendingCaret] = useState<number | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [exportPhase, setExportPhase] = useState<ExportPhase>({ status: 'idle' });
  const [refs, setRefs] = useState<NoteRefRecord[]>([]);
  const [refsLoading, setRefsLoading] = useState(true);
  const [refsError, setRefsError] = useState<string | null>(null);
  const [refsToken, setRefsToken] = useState(0);

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const caretRef = useRef(0);
  const savedRef = useRef<{ title: string; body: string; updatedAt: string }>({
    title: storedTitle,
    body: note.body,
    updatedAt: note.updatedAt,
  });
  const sequence = useRef(0);
  const timerRef = useRef<number | null>(null);
  const draftChecked = useRef(false);

  const derivedTitle = useMemo(() => firstHeading(body) ?? '', [body]);
  const displayTitle = titleTouched
    ? titleInput
    : derivedTitle.length > 0
      ? derivedTitle
      : storedTitle;
  const effectiveTitle = displayTitle.trim();
  // Until the library list is usable, every marker would look unknown and the
  // ref sync would wrongly drop rows. Both checks wait for `ready`.
  const missingCitationKeys = useMemo(
    () => (citationsReady ? unknownKeys(body, sources) : []),
    [body, citationsReady, sources],
  );
  const citedCount = useMemo(() => knownKeys(body).size, [body]);
  /** Cited keys that have a source; what the confirm panel and result report. */
  const foundCitationCount = citedCount - missingCitationKeys.length;
  const passageRefs = useMemo(
    () => refs.filter((ref) => ref.locator !== null || ref.quote !== null),
    [refs],
  );
  const backlinkGroups = useMemo(() => groupNoteBacklinks(refs, sources), [refs, sources]);
  const backlinkPassageCount = useMemo(
    () => backlinkGroups.reduce((total, group) => total + group.passageCount, 0),
    [backlinkGroups],
  );

  const persist = useCallback(
    async (title: string, text: string, seq: number): Promise<void> => {
      setStatus('saving');
      let saved: NoteRecord;
      try {
        saved = await updateNote({ id: note.id, title, body: text });
      } catch (caught) {
        if (seq !== sequence.current) return;

        setError({
          code: caught instanceof IpcError ? caught.code : 'E_INTERNAL',
          message: caught instanceof Error ? caught.message : 'The note could not be saved.',
        });
        setStatus('failed');
        return;
      }

      if (seq !== sequence.current) return;

      savedRef.current = { title: saved.title ?? '', body: saved.body, updatedAt: saved.updatedAt };
      clearNoteDraft(note.id);
      setError(null);
      setSavedAt(new Date().toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' }));
      setStatus('saved');
      onSaved(saved);

      // Ref reconciliation rides the same autosave: a save that succeeded must
      // not fail because the ref table lagged behind. It waits for the library
      // list, because an empty source list would derive an empty ref set.
      if (!citationsReady) return;
      try {
        const synced = await syncNoteRefs(note.id, text, sources);
        if (seq !== sequence.current) return;
        setRefs(synced);
        setRefsLoading(false);
        setRefsError(null);
      } catch (caught) {
        if (seq !== sequence.current) return;
        setRefsError(describeError(caught));
      }
    },
    [citationsReady, note.id, onSaved, sources],
  );

  // Autosave: arm one timer per editing burst, and keep the draft for recovery.
  useEffect(() => {
    if (body === savedRef.current.body && effectiveTitle === savedRef.current.title) {
      return;
    }

    setStatus('dirty');
    setError(null);
    writeNoteDraft(note.id, {
      title: effectiveTitle,
      titleTouched,
      body,
      baseUpdatedAt: savedRef.current.updatedAt,
      writtenAt: new Date().toISOString(),
    });

    sequence.current += 1;
    const seq = sequence.current;

    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
    }
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      void persist(effectiveTitle, body, seq);
    }, AUTOSAVE_DELAY_MS);

    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, [body, effectiveTitle, note.id, persist, titleTouched]);

  // Let the saved flash fade back to the resting label.
  useEffect(() => {
    if (status !== 'saved') return;
    const timer = window.setTimeout(() => setStatus('idle'), SAVED_FLASH_MS);
    return () => window.clearTimeout(timer);
  }, [status]);

  // Offer a recovered draft once, when this note opens. A draft that is stale
  // or equal to the saved note is dropped instead of offered: it must never
  // overwrite newer text from another window or session.
  useEffect(() => {
    if (draftChecked.current) return;
    draftChecked.current = true;

    const stored = readNoteDraft(note.id);
    if (stored === null) return;
    const decision = classifyNoteDraft({
      draft: stored,
      saved: { title: storedTitle, body: note.body, updatedAt: note.updatedAt },
      now: Date.now(),
    });
    if (decision === 'offer') setOfferedDraft(stored);
    else clearNoteDraft(note.id);
  }, [note.id, note.body, note.updatedAt, storedTitle]);

  // Load the stored refs once per note, and again when the library list first
  // arrives (the browser fallback parses keys through it). A failed load is
  // shown beside the backlinks; editing and saving still work.
  useEffect(() => {
    let cancelled = false;
    setRefsLoading(true);
    setRefsError(null);

    listNoteRefs(note.id, citationsReady ? sources : undefined)
      .then((loaded) => {
        if (cancelled) return;
        setRefs(loaded);
        setRefsLoading(false);
      })
      .catch((caught: unknown) => {
        if (cancelled) return;
        setRefsLoading(false);
        setRefsError(describeError(caught));
      });

    return () => {
      cancelled = true;
    };
  }, [citationsReady, note.id, refsToken, sources]);

  const retryRefs = useCallback(() => setRefsToken((token) => token + 1), []);

  // A library reload that fails closes the picker rather than leaving a stale
  // list insertable.
  useEffect(() => {
    if (!citationsReady) setPickerOpen(false);
  }, [citationsReady]);

  // An inserted citation moves focus back to the textarea, caret after the marker.
  useEffect(() => {
    if (pendingCaret === null) return;
    const textarea = textareaRef.current;
    if (textarea !== null) {
      textarea.focus();
      textarea.setSelectionRange(pendingCaret, pendingCaret);
    }
    setPendingCaret(null);
  }, [pendingCaret]);

  /** Writes the pending edit now; resolves once the save attempt has finished. */
  const flushNow = useCallback(async (): Promise<void> => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    if (body === savedRef.current.body && effectiveTitle === savedRef.current.title) {
      return;
    }
    sequence.current += 1;
    writeNoteDraft(note.id, {
      title: effectiveTitle,
      titleTouched,
      body,
      baseUpdatedAt: savedRef.current.updatedAt,
      writtenAt: new Date().toISOString(),
    });
    await persist(effectiveTitle, body, sequence.current);
  }, [body, effectiveTitle, note.id, persist, titleTouched]);

  const saveNow = useCallback((): void => {
    void flushNow();
  }, [flushNow]);

  const flushRef = useRef(flushNow);
  flushRef.current = flushNow;

  // Closing the window flushes the pending edit through the shared registry;
  // unmounting (switching notes) flushes the same way, so the debounce is never
  // the only thing that would have saved the text.
  useEffect(
    () => registerPendingSave({ label: `note:${note.id}`, flush: () => flushRef.current() }),
    [note.id],
  );

  useEffect(
    () => () => {
      void flushRef.current();
    },
    [],
  );

  const openPicker = (): void => {
    if (!citationsReady) return;
    const textarea = textareaRef.current;
    if (textarea !== null) caretRef.current = textarea.selectionStart;
    setPickerOpen(true);
  };

  const closePicker = (): void => {
    setPickerOpen(false);
    const textarea = textareaRef.current;
    if (textarea !== null) {
      textarea.focus();
      textarea.setSelectionRange(caretRef.current, caretRef.current);
    }
  };

  const handleCitationInsert = (
    key: string,
    locator: string | null,
    insertMode: InsertMode,
  ): void => {
    const result = insertCitation(body, caretRef.current, key, locator);
    setBody(result.body);
    caretRef.current = result.nextCaret;
    setPendingCaret(result.nextCaret);
    setPickerOpen(false);
    setMode('write');

    if (insertMode !== 'passage') return;

    const source = sources.find((candidate) => candidate.citeKey === key);
    if (source === undefined) return;

    // The row is deliberately pending: M3-01 has no selected text yet, so the
    // locator is the quote fallback and no page or anchor is claimed.
    void savePassageRef({
      noteId: note.id,
      sourceId: source.id,
      quote: locator ?? source.title,
      ...(locator === null ? {} : { locator }),
    })
      .then((saved) => {
        setRefs((current) => {
          const next = current.filter((ref) => ref.id !== saved.id);
          next.push(saved);
          return next;
        });
        setRefsError(null);
      })
      .catch((caught: unknown) => {
        setRefsError(describeError(caught));
      });
  };

  /**
   * Open the paper behind a backlink row. A passage ref carries its own id, so
   * the reader can show the pending passage state; a plain citation opens the
   * paper itself.
   */
  const openBacklink = (group: NoteBacklinkGroup): void => {
    if (group.passageRefId !== null) {
      navigate(
        `/reader/${encodeURIComponent(group.sourceId)}?focus=${encodeURIComponent(group.passageRefId)}`,
      );
      return;
    }
    navigate(`/reader/${encodeURIComponent(group.sourceId)}`);
  };

  /**
   * Export the live editor state, not the last autosaved note: the user pressed
   * Export on the text they see. Both files are built before either is saved.
   */
  const startExport = async (): Promise<void> => {
    setExportPhase({ status: 'running' });
    try {
      const result = await runNoteExport({ note: { title: effectiveTitle, body }, sources });
      setExportPhase({ status: 'done', result });
    } catch (caught) {
      setExportPhase({ status: 'failed', ...describeExportError(caught) });
    }
  };

  const restoreDraft = (): void => {
    if (offeredDraft === null) return;
    setTitleInput(offeredDraft.title);
    setTitleTouched(offeredDraft.titleTouched);
    setBody(offeredDraft.body);
    setOfferedDraft(null);
  };

  const discardDraft = (): void => {
    clearNoteDraft(note.id);
    setOfferedDraft(null);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
      event.preventDefault();
      saveNow();
      return;
    }
    if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key.toLowerCase() === 'c') {
      event.preventDefault();
      openPicker();
    }
  };

  const titleId = `note-title-${note.id}`;
  const bodyId = `note-body-${note.id}`;
  const saving = status === 'dirty' || status === 'saving';

  return (
    <div className="note-editor" onKeyDown={onKeyDown}>
      <div className="notes__editor-head">
        <span
          className={
            status === 'saved' ? 'notes__save-state notes__save-state--flash' : 'notes__save-state'
          }
          aria-live="polite"
        >
          <span
            className={saving ? 'notes__save-dot notes__save-dot--dirty' : 'notes__save-dot'}
            aria-hidden="true"
          />
          {statusLabel(status, savedAt)}
        </span>
        <div className="note-editor__actions">
          {listToggle}
          <button
            type="button"
            className="btn btn--sm btn--ghost"
            onClick={() => onDelete(note)}
            aria-label="Delete this note"
          >
            Delete
          </button>
        </div>
      </div>

      <label className="notes__label" htmlFor={titleId}>
        Note title
      </label>
      <input
        id={titleId}
        className="notes__title-input"
        value={displayTitle}
        onChange={(event) => {
          setTitleInput(event.target.value);
          setTitleTouched(true);
        }}
        placeholder="Note title"
        autoComplete="off"
      />

      <div className="note-editor__bar">
        <div className="note-editor__mode" role="group" aria-label="Editor mode">
          <button
            type="button"
            className="note-editor__mode-btn"
            aria-pressed={mode === 'write'}
            onClick={() => setMode('write')}
          >
            Write
          </button>
          <button
            type="button"
            className="note-editor__mode-btn"
            aria-pressed={mode === 'preview'}
            onClick={() => setMode('preview')}
          >
            Preview
          </button>
        </div>
        <span className="note-editor__hint">Ctrl+Enter saves now</span>
        <div className="note-editor__tools">
          <button
            type="button"
            className="btn btn--sm"
            onClick={openPicker}
            disabled={!citationsReady}
            aria-haspopup="dialog"
            aria-expanded={pickerOpen}
            title={
              citationsReady
                ? 'Insert a citation (Ctrl+Shift+C)'
                : sourcesStatus === 'loading'
                  ? 'Loading library sources…'
                  : 'Library sources are unavailable'
            }
          >
            Cite
          </button>
          <button
            type="button"
            className="btn btn--sm"
            onClick={() => setExportPhase({ status: 'confirming' })}
            disabled={exportPhase.status === 'running' || !citationsReady}
            title={
              citationsReady
                ? 'Export this note as Markdown and cited-only BibTeX'
                : 'Export needs the library source list'
            }
          >
            Export
          </button>
        </div>
      </div>

      {sourcesStatus === 'loading' ? (
        <p className="note-editor__hint" role="status">
          Loading library sources…
        </p>
      ) : null}

      {sourcesStatus === 'failed' ? (
        <div className="note-editor__warning" role="status">
          <span>
            {`Library sources could not be loaded, so citations cannot be inserted or checked (${
              sourcesError ?? 'unknown error'
            }).`}
          </span>
          <button type="button" className="btn btn--sm" onClick={onRetrySources}>
            Retry
          </button>
        </div>
      ) : null}

      {pickerOpen ? (
        <CitationPicker
          sources={sources}
          body={body}
          onInsert={handleCitationInsert}
          onClose={closePicker}
        />
      ) : null}

      <section className="note-refs" aria-label="Backlinks to papers">
        <p className="field__label">Backlinks</p>
        {!refsLoading && refsError === null && backlinkGroups.length > 0 ? (
          <p className="note-editor__hint">
            {`${backlinkGroups.length} ${
              backlinkGroups.length === 1 ? 'paper' : 'papers'
            }, ${backlinkPassageCount} ${
              backlinkPassageCount === 1 ? 'passage' : 'passages'
            } in this note.`}
          </p>
        ) : null}
        {refsLoading ? <p className="note-editor__hint">Loading backlinks…</p> : null}
        {refsError !== null ? (
          <div role="alert">
            <p className="note-editor__error-text">Could not load backlinks ({refsError}).</p>
            <button type="button" className="btn btn--sm" onClick={retryRefs}>
              Retry
            </button>
          </div>
        ) : null}
        {!refsLoading && refsError === null && backlinkGroups.length === 0 ? (
          <p className="note-editor__hint">
            No papers linked yet. Use Cite to add a paper or a passage.
          </p>
        ) : null}
        {backlinkGroups.length > 0 ? (
          <ul className="note-refs__list">
            {backlinkGroups.map((group) => {
              const authorLine = shortAuthors(group.authors);
              const meta = [authorLine, group.year === null ? '' : String(group.year)]
                .filter((part) => part.length > 0)
                .join(', ');
              const counts = `${group.refCount} ${group.refCount === 1 ? 'ref' : 'refs'}${
                group.passageCount > 0
                  ? `, ${group.passageCount} ${group.passageCount === 1 ? 'passage' : 'passages'}`
                  : ''
              }`;
              return (
                <li key={group.sourceId}>
                  <button
                    type="button"
                    className="note-refs__item"
                    onClick={() => openBacklink(group)}
                    title={
                      group.passageRefId === null
                        ? `Open ${group.title}`
                        : `Open ${group.title} at the cited passage`
                    }
                  >
                    <span className="note-refs__locator">{group.title}</span>
                    {meta.length > 0 ? <span className="note-refs__quote">{meta}</span> : null}
                    <span className="note-refs__key mono">{counts}</span>
                  </button>
                </li>
              );
            })}
          </ul>
        ) : null}
      </section>

      <section className="note-refs" aria-label="Cited passages">
        <p className="field__label">Cited passages</p>
        {refsLoading ? <p className="note-editor__hint">Loading citations…</p> : null}
        {!refsLoading && refsError === null && passageRefs.length === 0 ? (
          <p className="note-editor__hint">
            No passages cited yet. Use Cite, type a locator such as p. 12, then Cite passage.
          </p>
        ) : null}
        {passageRefs.length > 0 ? (
          <ul className="note-refs__list">
            {passageRefs.map((ref) => {
              const quote =
                ref.quote === null || ref.quote === ref.locator
                  ? null
                  : truncateWords(ref.quote, 18);
              return (
                <li key={ref.id}>
                  <div className="note-refs__item">
                    <span className="note-refs__key mono">{ref.citeKey}</span>
                    <span className="note-refs__locator">{ref.locator ?? 'Passage'}</span>
                    <span className="note-refs__quote" title={ref.quote ?? undefined}>
                      {quote ?? 'No quote stored'}
                    </span>
                    {ref.anchor === null ? (
                      <span className="note-editor__hint">No anchor yet</span>
                    ) : (
                      <Link
                        className="btn btn--sm btn--ghost"
                        to={`/reader/${encodeURIComponent(ref.sourceId)}?focus=${encodeURIComponent(ref.id)}`}
                        aria-label={`Jump to passage: ${quote ?? ref.locator ?? ref.citeKey}`}
                        title={`Jump to the cited passage on page ${ref.anchor.page ?? ref.page ?? 1}`}
                      >
                        Jump to passage
                      </Link>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        ) : null}
      </section>

      {offeredDraft !== null ? (
        <div className="note-editor__draft" role="status">
          <span>Restore draft? An unsaved version of this note was kept on this device.</span>
          <button type="button" className="btn btn--sm" onClick={restoreDraft}>
            Restore draft
          </button>
          <button type="button" className="btn btn--sm btn--ghost" onClick={discardDraft}>
            Discard
          </button>
        </div>
      ) : null}

      {exportPhase.status === 'confirming' ? (
        <div className="note-editor__draft" role="region" aria-label="Confirm note export">
          <span>
            {foundCitationCount === 0
              ? 'This note cites no library sources. Export the note text with an empty .bib?'
              : `Export ${foundCitationCount} cited ${foundCitationCount === 1 ? 'source' : 'sources'} as Markdown and a cited-only BibTeX.`}
          </span>
          {missingCitationKeys.length > 0 ? (
            <span>
              {`Not in the library, so left out of the references: ${missingCitationKeys.join(', ')}.`}
            </span>
          ) : null}
          <button type="button" className="btn btn--sm" onClick={() => void startExport()}>
            Export files
          </button>
          <button
            type="button"
            className="btn btn--sm btn--ghost"
            onClick={() => setExportPhase({ status: 'idle' })}
          >
            Cancel
          </button>
        </div>
      ) : null}

      {exportPhase.status === 'running' ? (
        <div className="note-editor__banner" role="status">
          <span>Exporting Markdown and BibTeX…</span>
        </div>
      ) : null}

      {exportPhase.status === 'done' ? (
        <div className="note-editor__banner" role="status">
          <span>
            {`Exported ${exportPhase.result.count} cited ${exportPhase.result.count === 1 ? 'source' : 'sources'}.`}
          </span>
          <span className="mono">
            {`${exportPhase.result.markdown.fileName} (${formatBytes(exportPhase.result.markdown.byteSize)})`}
          </span>
          <span className="mono">
            {`${exportPhase.result.bibtex.fileName} (${formatBytes(exportPhase.result.bibtex.byteSize)})`}
          </span>
          <button
            type="button"
            className="btn btn--sm btn--ghost"
            onClick={() => setExportPhase({ status: 'idle' })}
          >
            Dismiss
          </button>
        </div>
      ) : null}

      {exportPhase.status === 'failed' ? (
        <div className="note-editor__error" role="alert">
          <span>{`Could not export (${exportPhase.code}). ${exportPhase.message}`}</span>
          <button type="button" className="btn btn--sm" onClick={() => void startExport()}>
            Retry
          </button>
          <button
            type="button"
            className="btn btn--sm btn--ghost"
            onClick={() => setExportPhase({ status: 'idle' })}
          >
            Dismiss
          </button>
        </div>
      ) : null}

      {status === 'failed' && error !== null ? (
        <div className="note-editor__error" role="alert">
          <span>{`Could not save (${error.code}). Your text is kept on this device as a draft.`}</span>
          <button type="button" className="btn btn--sm" onClick={saveNow}>
            Retry
          </button>
        </div>
      ) : null}

      {missingCitationKeys.length > 0 ? (
        <div className="note-editor__warning" role="status">
          <span>
            {`Cited keys not in the library: ${missingCitationKeys.join(', ')}. Fix or remove them before export.`}
          </span>
        </div>
      ) : null}

      {mode === 'write' ? (
        <>
          <label className="notes__label" htmlFor={bodyId}>
            Note body, Markdown
          </label>
          <textarea
            id={bodyId}
            ref={textareaRef}
            className="notes__textarea"
            value={body}
            onChange={(event) => {
              setBody(event.target.value);
              caretRef.current = event.target.selectionStart;
            }}
            onSelect={(event) => {
              caretRef.current = event.currentTarget.selectionStart;
            }}
            placeholder="Write in Markdown. Start with # Title to name the note."
            spellCheck
          />
        </>
      ) : (
        <div className="notes__preview" role="region" aria-label="Markdown preview">
          {body.trim().length === 0 ? (
            <p className="muted">Nothing to preview yet.</p>
          ) : (
            <div dangerouslySetInnerHTML={{ __html: renderNotePreview(body) }} />
          )}
        </div>
      )}

      <p className="note-editor__footnote muted">
        {`Citations are Markdown markers, e.g. [@okafor2024sparse]. Use Cite or Ctrl+Shift+C to insert one at the caret. Changes save ${AUTOSAVE_DELAY_MS / 1000} s after you stop typing.`}
      </p>
    </div>
  );
}
