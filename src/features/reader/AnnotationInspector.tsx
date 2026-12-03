import { useEffect, useRef, useState } from 'react';
import type { AnnotationColor, AnnotationRecord } from '../../services/contracts';
import { registerPendingSave } from '../../services/pendingSaves';
import { ReaderErrorNote } from './ReaderErrorNote';
import type { ReaderErrorView } from './readerError';
import {
  ANNOTATION_COLORS,
  annotationColorSpec,
  compareAnnotations,
  excerpt,
  filterByColor,
  isOrphanedAnnotation,
} from './annotationModel';
import { ANNOTATIONS_FLOOR_HEIGHT } from './railSplit';

export interface AnnotationInspectorProps {
  annotations: readonly AnnotationRecord[];
  /** True when a document is on the page, so the empty copy can offer selection. */
  hasDocument: boolean;
  selectedId: string | null;
  filterColor: AnnotationColor | 'all';
  loading?: boolean;
  error?: ReaderErrorView | null;
  /** Inline in the rail, or the glyph-mode flyout that fills its own frame. */
  variant?: 'inline' | 'flyout';
  /**
   * Height of the inline inspector in px, owned by the rail split. Ignored for
   * the flyout, which fills its own frame. The panel is its own scroll area, so
   * a short split keeps the list reachable without growing the rail.
   */
  inlineHeight?: number;
  onFilterColor: (color: AnnotationColor | 'all') => void;
  onSelect: (annotation: AnnotationRecord) => void;
  /** Clears the selected annotation; Escape in the comment editor uses it. */
  onDeselect?: () => void;
  onUpdate: (id: string, patch: { color?: AnnotationColor; body?: string }) => void;
  onDelete: (annotation: AnnotationRecord) => void;
  onLocateManually: (annotation: AnnotationRecord) => void;
}

const FILTERS: readonly (AnnotationColor | 'all')[] = ['all', 'yellow', 'green', 'blue', 'pink'];

/** Debounce before a comment draft is written; matches the other editors. */
const ANNOTATION_AUTOSAVE_MS = 800;

/**
 * Annotation list mounted under the section rail (UX section 5.1, TASKS M3-02).
 *
 * Rows are buttons labelled with page and quote so the keyboard reaches every
 * annotation. Clicking a row jumps to its rectangles; an orphan (anchor missing,
 * method `orphan`, or no rects) instead offers the honest "Locate manually" hint.
 * The selected row opens an inline editor for colour and Markdown body, plus the
 * Delete action that the reader turns into its 5 s undo toast.
 */
export function AnnotationInspector({
  annotations,
  hasDocument,
  selectedId,
  filterColor,
  loading = false,
  error = null,
  variant = 'inline',
  inlineHeight,
  onFilterColor,
  onSelect,
  onDeselect,
  onUpdate,
  onDelete,
  onLocateManually,
}: AnnotationInspectorProps) {
  const selected = annotations.find((annotation) => annotation.id === selectedId) ?? null;
  const [draft, setDraft] = useState('');
  const listRef = useRef<HTMLDivElement>(null);
  /** The id whose row was already brought into view. */
  const scrolledTo = useRef<string | null>(null);

  /** The annotation list as of this render, readable from timers and unmount. */
  const annotationsRef = useRef(annotations);
  annotationsRef.current = annotations;
  const onUpdateRef = useRef(onUpdate);
  onUpdateRef.current = onUpdate;
  /** The latest local text and the annotation it belongs to. */
  const latest = useRef<{ id: string; body: string } | null>(null);
  const timerRef = useRef<number | null>(null);

  const cancelTimer = (): void => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  };

  /**
   * Writes one draft against the id it was typed on. A row that has since been
   * deleted (or is no longer in the list) is never written back: a pending
   * comment must not resurrect a deleted annotation.
   */
  const saveDraft = (id: string, body: string): void => {
    const current = annotationsRef.current.find((annotation) => annotation.id === id);
    if (current === undefined) return;
    if ((current.bodyMd ?? '') === body) return;
    onUpdateRef.current(id, { body });
  };

  /** Writes the debounced draft now, if one is pending. */
  const flushDraft = (): void => {
    if (timerRef.current === null) return;
    cancelTimer();
    const pending = latest.current;
    if (pending === null) return;
    saveDraft(pending.id, pending.body);
  };
  const flushRef = useRef(flushDraft);
  flushRef.current = flushDraft;

  // Switching annotation flushes the text typed on the previous one before the
  // new row replaces the box. The same body can arrive back from the server
  // after a save; a newer local edit must not be overwritten by that echo.
  useEffect(() => {
    flushRef.current();
    const id = selected?.id ?? null;
    const body = selected?.bodyMd ?? '';
    if (id !== null && latest.current?.id === id && latest.current.body !== body) {
      return;
    }
    latest.current = id === null ? null : { id, body };
    setDraft(body);
  }, [selected?.id, selected?.bodyMd]);

  // Closing the window and unmounting the inspector both flush a pending draft.
  useEffect(
    () => registerPendingSave({ label: 'annotation:comment', flush: () => flushRef.current() }),
    [],
  );
  useEffect(
    () => () => {
      flushRef.current();
    },
    [],
  );

  const handleDraftChange = (value: string): void => {
    setDraft(value);
    const id = selected?.id ?? null;
    if (id === null) return;
    latest.current = { id, body: value };
    cancelTimer();
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null;
      flushRef.current();
    }, ANNOTATION_AUTOSAVE_MS);
  };

  /** The explicit Save button; cancels the debounce and writes at once. */
  const saveNow = (): void => {
    if (selected === null) return;
    cancelTimer();
    latest.current = { id: selected.id, body: draft };
    saveDraft(selected.id, draft);
  };

  const handleDelete = (annotation: AnnotationRecord): void => {
    // The delete wins over an unsaved comment: drop the pending draft so it can
    // never be written back onto a row that is being removed.
    cancelTimer();
    latest.current = null;
    onDelete(annotation);
  };

  // A highlight clicked on the page selects here; the row has to be visible or
  // the selection has nowhere to edit. Only a new id scrolls, so editing the
  // body does not re-centre the rail on every keystroke.
  useEffect(() => {
    if (selectedId === null || selectedId === scrolledTo.current) return;
    scrolledTo.current = selectedId;
    const row = listRef.current?.querySelector<HTMLElement>(
      `[data-annotation-row="${selectedId}"]`,
    );
    row?.scrollIntoView({ block: 'nearest' });
  }, [selectedId]);

  const visible = filterByColor(annotations, filterColor).sort(compareAnnotations);

  return (
    <section
      aria-label="Annotations"
      className={
        variant === 'flyout'
          ? 'annotation-inspector annotation-inspector--flyout'
          : 'annotation-inspector'
      }
      style={{
        borderTop: '1px solid var(--line)',
        display: 'grid',
        // Rows keep their content height in a tall panel; stretching them would
        // spread the filters and rows over hundreds of empty pixels.
        alignContent: 'start',
        gap: 8,
        padding: '8px 10px 10px',
        // The rail split owns the inline height; the flyout fills its frame.
        height: variant === 'flyout' ? undefined : inlineHeight,
        flex: variant === 'flyout' ? undefined : '0 0 auto',
        minHeight: variant === 'flyout' ? undefined : ANNOTATIONS_FLOOR_HEIGHT,
        overflowY: 'auto',
      }}
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'baseline',
          justifyContent: 'space-between',
          gap: 8,
          minWidth: 0,
        }}
      >
        <h2 className="pane-title">Annotations</h2>
        <span className="reader-rail__mark mono" style={{ display: 'inline', fontSize: 10 }}>
          {annotations.length}
        </span>
      </div>

      <div
        role="group"
        aria-label="Filter annotations by colour"
        style={{
          display: 'grid',
          gridTemplateColumns: 'auto repeat(4, minmax(0, 1fr))',
          alignItems: 'center',
          margin: '0 -10px',
        }}
      >
        <button
          type="button"
          className="btn btn--ghost btn--sm"
          aria-pressed={filterColor === 'all'}
          onClick={() => onFilterColor('all')}
          style={{ justifySelf: 'start', padding: '2px 8px', fontSize: 10.5 }}
        >
          All
        </button>
        {FILTERS.filter((color): color is AnnotationColor => color !== 'all').map((color) => {
          const spec = annotationColorSpec(color);
          return (
            <button
              key={color}
              type="button"
              className="btn btn--ghost btn--sm"
              aria-label={`Filter ${spec.label.toLowerCase()} annotations`}
              aria-pressed={filterColor === color}
              title={`${spec.label} annotations`}
              onClick={() => onFilterColor(color)}
              style={{
                display: 'grid',
                placeItems: 'center',
                width: '100%',
                height: 44,
                padding: 0,
                border: 0,
                background: 'transparent',
                opacity: filterColor === 'all' || filterColor === color ? 1 : 0.5,
              }}
            >
              {/* 28 px swatch inside a 44 px target: the dot stays small, the hit area clears 24 px. */}
              <span
                aria-hidden="true"
                style={{
                  display: 'block',
                  width: 28,
                  height: 28,
                  borderRadius: '50%',
                  border: `1px solid ${spec.outline}`,
                  background: spec.dot,
                }}
              />
            </button>
          );
        })}
      </div>

      {error !== null ? <ReaderErrorNote error={error} /> : null}

      {loading ? (
        <p className="field__hint" role="status" style={{ margin: 0 }}>
          Loading annotations…
        </p>
      ) : visible.length === 0 ? (
        <p className="reader-rail__empty">
          {annotations.length === 0
            ? hasDocument
              ? 'No annotations yet. Select text in the document to highlight it.'
              : 'Annotations appear once a document is open.'
            : 'No annotations in this colour.'}
        </p>
      ) : (
        <div ref={listRef} role="list" style={{ display: 'grid', gap: 4 }}>
          {visible.map((annotation) => {
            const spec = annotationColorSpec(annotation.color);
            const orphaned = isOrphanedAnnotation(annotation);
            const quote = annotation.anchor?.quote ?? '';
            const label = `Highlight, page ${annotation.page}: "${excerpt(quote, 12)}"`;
            const active = annotation.id === selectedId;

            return (
              <div key={annotation.id} role="listitem" style={{ display: 'grid', minWidth: 0 }}>
                <button
                  type="button"
                  className={active ? 'section-item section-item--active' : 'section-item'}
                  aria-label={orphaned ? `${label}. Locate manually.` : label}
                  aria-current={active ? 'true' : undefined}
                  data-annotation-row={annotation.id}
                  onClick={() => (orphaned ? onLocateManually(annotation) : onSelect(annotation))}
                  style={{
                    alignItems: 'flex-start',
                    flexDirection: 'column',
                    gap: 2,
                    padding: '5px 8px',
                    minWidth: 0,
                  }}
                >
                  <span
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 5,
                      width: '100%',
                      minWidth: 0,
                    }}
                  >
                    <span
                      aria-hidden="true"
                      style={{
                        flex: '0 0 auto',
                        width: 8,
                        height: 8,
                        borderRadius: '50%',
                        background: spec.dot,
                      }}
                    />
                    <span className="mono" style={{ color: 'var(--muted-2)', fontSize: 9.5 }}>
                      p. {annotation.page}
                    </span>
                    <span
                      style={{
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                        flex: 1,
                        minWidth: 0,
                      }}
                    >
                      {excerpt(quote, 8) || excerpt(annotation.bodyMd, 8) || 'Annotation'}
                    </span>
                  </span>
                  {excerpt(annotation.bodyMd, 12) === '' ? null : (
                    <span
                      className="field__hint"
                      style={{
                        margin: 0,
                        textAlign: 'left',
                        minWidth: 0,
                        overflowWrap: 'anywhere',
                      }}
                    >
                      {excerpt(annotation.bodyMd, 12)}
                    </span>
                  )}
                  {orphaned ? (
                    <span style={{ color: 'var(--warning)', fontSize: 10 }}>Locate manually</span>
                  ) : null}
                </button>
              </div>
            );
          })}
        </div>
      )}

      {selected === null ? null : (
        <div
          role="region"
          aria-label={`Annotation on page ${selected.page}`}
          style={{
            display: 'grid',
            gap: 6,
            paddingTop: 8,
            borderTop: '1px solid var(--line)',
          }}
        >
          <blockquote
            style={{
              margin: 0,
              color: 'var(--muted)',
              fontStyle: 'italic',
              fontSize: 10.5,
              lineHeight: 1.45,
            }}
          >
            “{excerpt(selected.anchor?.quote, 24)}”
          </blockquote>

          <div role="group" aria-label="Annotation colour" style={{ display: 'flex', gap: 4 }}>
            {ANNOTATION_COLORS.map((spec) => (
              <button
                key={spec.id}
                type="button"
                className="btn btn--ghost btn--sm"
                aria-label={`Set ${spec.label.toLowerCase()}`}
                aria-pressed={selected.color === spec.id}
                title={spec.label}
                onClick={() => onUpdate(selected.id, { color: spec.id })}
                style={{
                  width: 20,
                  height: 20,
                  padding: 0,
                  borderRadius: '50%',
                  border:
                    selected.color === spec.id
                      ? '2px solid var(--fg)'
                      : `1px solid ${spec.outline}`,
                  background: spec.dot,
                }}
              />
            ))}
          </div>

          <label htmlFor="annotation-body" className="field__hint">
            Note body (Markdown)
          </label>
          <textarea
            id="annotation-body"
            className="field__input"
            rows={3}
            value={draft}
            onChange={(event) => handleDraftChange(event.target.value)}
            onKeyDown={(event) => {
              // The window handler skips keys from fields, so Escape is handled
              // here: flush the pending comment and drop the selection, which
              // also removes the page outline and editor (UX section 8).
              if (event.key !== 'Escape') return;
              event.preventDefault();
              event.stopPropagation();
              flushDraft();
              onDeselect?.();
            }}
            style={{ resize: 'vertical', minHeight: 56 }}
          />
          <span className="field__hint" style={{ margin: 0 }}>
            Changes save automatically after you pause.
          </span>
          <div style={{ display: 'flex', justifyContent: 'space-between', gap: 6 }}>
            <button
              type="button"
              className="btn btn--ghost btn--sm"
              onClick={() => handleDelete(selected)}
              style={{ color: 'var(--danger)' }}
            >
              Delete
            </button>
            <button
              type="button"
              className="btn btn--primary btn--sm"
              disabled={draft === (selected.bodyMd ?? '')}
              onClick={saveNow}
            >
              Save
            </button>
          </div>

          {isOrphanedAnnotation(selected) ? (
            <button
              type="button"
              className="btn btn--ghost btn--sm"
              onClick={() => onLocateManually(selected)}
            >
              Locate manually
            </button>
          ) : (
            <button
              type="button"
              className="btn btn--ghost btn--sm"
              onClick={() => onSelect(selected)}
            >
              Jump to passage
            </button>
          )}
        </div>
      )}
    </section>
  );
}
