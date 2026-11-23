import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { Link } from 'react-router-dom';
import type { AnnotationColor } from '../../services/contracts';
import { ReaderErrorNote } from './ReaderErrorNote';
import { ANNOTATION_COLORS } from './annotationModel';
import type { ReaderErrorView } from './readerError';
import './reader-selection.css';

export interface SelectionRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** One note the cite composer can append to; the list is newest-first. */
export interface CiteNoteChoice {
  id: string;
  title: string;
}

/** The note a passage was cited into, shown in the confirmation. */
export interface CiteSaved {
  noteId: string;
  noteTitle: string;
}

/**
 * Everything the cite composer needs from the reader. `blockedReason` is the
 * honest explanation when citing cannot start (no project, no library row, a
 * locally picked file), and `error` is a failed save.
 */
export interface CiteComposerState {
  loading: boolean;
  notes: readonly CiteNoteChoice[];
  saving: boolean;
  error: ReaderErrorView | null;
  saved: CiteSaved | null;
  blockedReason: string | null;
  onConfirm: (input: { noteId: string | null; locator: string | null }) => void;
}

export interface SelectionToolbarProps {
  /** Selection bounding box in viewport coordinates. */
  rect: SelectionRect;
  busy?: boolean;
  error?: ReaderErrorView | null;
  /** Blocks every create action and explains why; the selection stays visible. */
  disabledReason?: string | null;
  cite: CiteComposerState;
  onCiteOpen: () => void;
  onHighlight: (color: AnnotationColor) => void;
  onNote: (body: string) => void;
  onDismiss: () => void;
}

const TOOLBAR_WIDTH = 384;
/** A stacked toolbar sizes to its message; the clamp keeps it off the edges. */
const STACKED_MAX_WIDTH = 380;
const CITE_WIDTH = 340;
const TOOLBAR_HEIGHT = 42;
const COMPOSER_HEIGHT = 190;
const CITE_HEIGHT = 300;
const GAP = 8;

function viewportWidth(): number {
  return typeof window === 'undefined' ? 1024 : window.innerWidth;
}

type Mode = 'actions' | 'note' | 'cite';

/**
 * Small toolbar that appears near a text selection (UX section 8).
 *
 * The four colour swatches create a highlight in one click; "Note" expands a
 * Markdown composer; "Cite passage" opens a note picker, an optional locator
 * and a save action that anchors the selected quote. It is positioned above the
 * selection when there is room, below otherwise, and clamped to the viewport.
 * Escape cancels the open composer (or dismisses the toolbar); every control is
 * a real button with a visible focus ring from the shared styles.
 */
export function SelectionToolbar({
  rect,
  busy = false,
  error = null,
  disabledReason = null,
  cite,
  onCiteOpen,
  onHighlight,
  onNote,
  onDismiss,
}: SelectionToolbarProps) {
  const [mode, setMode] = useState<Mode>('actions');
  const [body, setBody] = useState('');
  const [target, setTarget] = useState<string>('new');
  const [locator, setLocator] = useState('');
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (mode !== 'note') return;
    textareaRef.current?.focus();
  }, [mode]);

  const closeComposer = (): void => {
    setMode('actions');
    setBody('');
    setLocator('');
    setTarget('new');
  };

  const height = mode === 'note' ? COMPOSER_HEIGHT : mode === 'cite' ? CITE_HEIGHT : TOOLBAR_HEIGHT;
  const above = rect.top - height - GAP;
  const stacked = disabledReason !== null || error !== null;
  const maxWidth = mode === 'cite' ? CITE_WIDTH : stacked ? STACKED_MAX_WIDTH : TOOLBAR_WIDTH;
  const left = Math.max(GAP, Math.min(rect.left, viewportWidth() - maxWidth - GAP));
  const top = above >= GAP ? above : rect.top + rect.height + GAP;

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    if (mode === 'cite' && cite.saved === null) {
      closeComposer();
      return;
    }
    if (mode === 'note') {
      closeComposer();
      return;
    }
    onDismiss();
  };

  const saveNote = (): void => {
    const trimmed = body.trim();
    if (trimmed.length === 0 || busy) return;
    onNote(body);
  };

  const effectiveTarget =
    target !== 'new' && cite.notes.some((note) => note.id === target) ? target : 'new';

  const confirmCite = (): void => {
    if (cite.saving || cite.loading || cite.blockedReason !== null) return;
    const trimmed = locator.trim();
    cite.onConfirm({
      noteId: effectiveTarget === 'new' ? null : effectiveTarget,
      locator: trimmed.length === 0 ? null : trimmed,
    });
  };

  return (
    <div
      role="toolbar"
      aria-label="Selection actions"
      className={[
        'selection-toolbar',
        mode === 'note' ? 'selection-toolbar--composing' : '',
        mode === 'cite' ? 'selection-toolbar--cite' : '',
        stacked ? 'selection-toolbar--stacked' : '',
      ]
        .filter((name) => name.length > 0)
        .join(' ')}
      style={{
        position: 'fixed',
        left,
        top,
        zIndex: 40,
      }}
      onMouseDown={(event) => event.stopPropagation()}
      onKeyDown={handleKeyDown}
    >
      {disabledReason !== null ? (
        <div style={{ display: 'grid', gap: 6 }}>
          <p className="field__hint selection-toolbar__message" role="status">
            {disabledReason}
          </p>
          <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
            <button type="button" className="btn btn--ghost btn--sm" onClick={onDismiss}>
              Close
            </button>
          </div>
        </div>
      ) : mode === 'note' ? (
        <div style={{ display: 'grid', gap: 6 }}>
          <label
            htmlFor="selection-note-body"
            style={{ color: 'var(--muted)', fontSize: 10.5, letterSpacing: '0.04em' }}
          >
            Note annotation (Markdown)
          </label>
          <textarea
            id="selection-note-body"
            ref={textareaRef}
            className="field__input"
            rows={4}
            value={body}
            placeholder="Why does this matter?"
            onChange={(event) => setBody(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                event.preventDefault();
                closeComposer();
              }
              if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
                event.preventDefault();
                saveNote();
              }
            }}
            style={{ resize: 'vertical', minHeight: 64 }}
          />
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
            <button type="button" className="btn btn--ghost btn--sm" onClick={closeComposer}>
              Cancel
            </button>
            <button
              type="button"
              className="btn btn--primary btn--sm"
              disabled={busy || body.trim().length === 0}
              onClick={saveNote}
            >
              Save note
            </button>
          </div>
        </div>
      ) : mode === 'cite' ? (
        <div className="selection-toolbar__cite" role="group" aria-label="Cite passage">
          {cite.saved !== null ? (
            <div className="selection-toolbar__confirmed" role="status">
              <p className="selection-toolbar__message">
                Cited in <strong>{cite.saved.noteTitle.trim() || 'Untitled note'}</strong>.
              </p>
              <div className="selection-toolbar__cite-actions">
                <Link
                  className="btn btn--primary btn--sm"
                  to={`/notes?note=${encodeURIComponent(cite.saved.noteId)}`}
                >
                  Open note
                </Link>
                <button type="button" className="btn btn--ghost btn--sm" onClick={onDismiss}>
                  Done
                </button>
              </div>
            </div>
          ) : (
            <>
              <label className="selection-toolbar__cite-label" htmlFor="selection-cite-note">
                Note
              </label>
              <select
                id="selection-cite-note"
                className="field__input"
                value={effectiveTarget}
                disabled={cite.loading || cite.saving}
                onChange={(event) => setTarget(event.target.value)}
              >
                <option value="new">New note</option>
                {cite.notes.map((note) => (
                  <option key={note.id} value={note.id}>
                    {note.title.trim() || 'Untitled note'}
                  </option>
                ))}
              </select>

              {cite.loading ? (
                <p className="field__hint selection-toolbar__cite-hint" role="status">
                  Loading notes…
                </p>
              ) : cite.blockedReason === null && cite.notes.length === 0 ? (
                <p className="field__hint selection-toolbar__cite-hint">
                  No notes in this project yet. A new note will be created.
                </p>
              ) : null}

              <label className="selection-toolbar__cite-label" htmlFor="selection-cite-locator">
                Locator (optional)
              </label>
              <input
                id="selection-cite-locator"
                className="field__input"
                value={locator}
                placeholder="p. 12"
                autoComplete="off"
                disabled={cite.saving}
                onChange={(event) => setLocator(event.target.value)}
              />

              {cite.blockedReason !== null ? (
                <p className="field__hint selection-toolbar__message" role="status">
                  {cite.blockedReason}
                </p>
              ) : null}

              {cite.error !== null ? (
                <ReaderErrorNote
                  error={cite.error}
                  className="selection-toolbar__message selection-toolbar__message--error"
                />
              ) : null}

              <div className="selection-toolbar__cite-actions">
                <button type="button" className="btn btn--ghost btn--sm" onClick={closeComposer}>
                  Cancel
                </button>
                <button
                  type="button"
                  className="btn btn--primary btn--sm"
                  disabled={cite.saving || cite.loading || cite.blockedReason !== null}
                  onClick={confirmCite}
                >
                  {cite.saving ? 'Saving…' : 'Cite passage'}
                </button>
              </div>
            </>
          )}
        </div>
      ) : (
        <>
          <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
            {ANNOTATION_COLORS.slice(0, 4).map((spec) => (
              <button
                key={spec.id}
                type="button"
                className="btn btn--ghost btn--sm"
                aria-label={`${spec.label} highlight`}
                title={`${spec.label} highlight`}
                disabled={busy}
                onClick={() => onHighlight(spec.id)}
                style={{
                  width: 26,
                  height: 26,
                  padding: 0,
                  borderRadius: '50%',
                  border: `1px solid ${spec.outline}`,
                  background: spec.dot,
                }}
              >
                <span className="sr-only">{spec.label}</span>
              </button>
            ))}
          </div>
          <span style={{ width: 1, background: 'var(--line)' }} aria-hidden="true" />
          <button
            type="button"
            className="btn btn--ghost btn--sm"
            disabled={busy}
            onClick={() => setMode('note')}
          >
            Note
          </button>
          <button
            type="button"
            className="btn btn--ghost btn--sm"
            disabled={busy}
            onClick={() => {
              setTarget('new');
              setLocator('');
              setMode('cite');
              onCiteOpen();
            }}
          >
            Cite passage
          </button>
          <button type="button" className="btn btn--ghost btn--sm" onClick={onDismiss}>
            Close
          </button>
        </>
      )}

      {error === null ? null : (
        <ReaderErrorNote
          error={error}
          className="selection-toolbar__message selection-toolbar__message--error"
        />
      )}
    </div>
  );
}
