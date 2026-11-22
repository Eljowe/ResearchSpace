import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import type { AnnotationColor } from '../../services/contracts';
import { ANNOTATION_COLORS } from './annotationModel';
import './reader-selection.css';

export interface SelectionRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface SelectionToolbarProps {
  /** Selection bounding box in viewport coordinates. */
  rect: SelectionRect;
  busy?: boolean;
  error?: string | null;
  /** Blocks every create action and explains why; the selection stays visible. */
  disabledReason?: string | null;
  onHighlight: (color: AnnotationColor) => void;
  onNote: (body: string) => void;
  onDismiss: () => void;
}

const TOOLBAR_WIDTH = 306;
/** A stacked toolbar sizes to its message; the clamp keeps it off the edges. */
const STACKED_MAX_WIDTH = 380;
const TOOLBAR_HEIGHT = 42;
const COMPOSER_HEIGHT = 190;
const GAP = 8;

function viewportWidth(): number {
  return typeof window === 'undefined' ? 1024 : window.innerWidth;
}

/**
 * Small toolbar that appears near a text selection (UX section 8).
 *
 * The four colour swatches create a highlight in one click; "Note" expands a
 * Markdown composer. It is positioned above the selection when there is room,
 * below otherwise, and clamped to the viewport. Escape dismisses it; every
 * control is a real button with a visible focus ring from the shared styles.
 */
export function SelectionToolbar({
  rect,
  busy = false,
  error = null,
  disabledReason = null,
  onHighlight,
  onNote,
  onDismiss,
}: SelectionToolbarProps) {
  const [composing, setComposing] = useState(false);
  const [body, setBody] = useState('');
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (!composing) return;
    textareaRef.current?.focus();
  }, [composing]);

  const height = composing ? COMPOSER_HEIGHT : TOOLBAR_HEIGHT;
  const above = rect.top - height - GAP;
  const stacked = disabledReason !== null || error !== null;
  const left = Math.max(
    GAP,
    Math.min(rect.left, viewportWidth() - (stacked ? STACKED_MAX_WIDTH : TOOLBAR_WIDTH) - GAP),
  );
  const top = above >= GAP ? above : rect.top + rect.height + GAP;

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    if (composing) {
      setComposing(false);
      setBody('');
      return;
    }
    onDismiss();
  };

  const saveNote = (): void => {
    const trimmed = body.trim();
    if (trimmed.length === 0 || busy) return;
    onNote(body);
  };

  return (
    <div
      role="toolbar"
      aria-label="Selection actions"
      className={[
        'selection-toolbar',
        composing ? 'selection-toolbar--composing' : '',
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
      ) : composing ? (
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
                setComposing(false);
                setBody('');
              }
              if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
                event.preventDefault();
                saveNote();
              }
            }}
            style={{ resize: 'vertical', minHeight: 64 }}
          />
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
            <button
              type="button"
              className="btn btn--ghost btn--sm"
              onClick={() => {
                setComposing(false);
                setBody('');
              }}
            >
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
            onClick={() => setComposing(true)}
          >
            Note
          </button>
          <button type="button" className="btn btn--ghost btn--sm" onClick={onDismiss}>
            Close
          </button>
        </>
      )}

      {error === null ? null : (
        <p
          className="field__hint selection-toolbar__message selection-toolbar__message--error"
          role="alert"
        >
          {error}
        </p>
      )}
    </div>
  );
}
