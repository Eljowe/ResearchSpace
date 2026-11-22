/**
 * Export dialog (TASKS M5-05).
 *
 * Opened from the library toolbar. The scope radios and format list are native
 * inputs, so keyboard operation and focus are the browser's; focus moves into
 * the dialog on open and `Esc` closes it. Counts come from the pure model, the
 * file is built and saved by `runExport` only after Export is pressed, and a
 * failed run keeps the chosen scope so Retry re-runs exactly the same export.
 */

import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import type { Note, Source } from '../../lib/db/types';
import { describeExportError, runExport, type ExportRunResult } from '../../services/export';
import {
  countFor,
  formatLabel,
  FORMAT_OPTIONS,
  type ExportFormat,
  type ExportScope,
} from './exportModel';
import './export.css';

type ScopeKind = 'library' | 'selection' | 'cited' | 'collection';

type Phase =
  | { status: 'idle' }
  | { status: 'running' }
  | { status: 'done'; result: ExportRunResult }
  | { status: 'failed'; code: string; message: string };

/** The library's selected collection, as the dialog needs it. */
export interface CollectionExportOption {
  id: string;
  name: string;
  /** Source ids the collection covers (its subtree, as the library filter does). */
  sourceIds: readonly string[];
}

/** Where the notes list stands, so the cited scope can say why it is disabled. */
export type ExportNotesStatus = 'loading' | 'ready' | 'failed';

export interface ExportDialogProps {
  sources: readonly Source[];
  notes: readonly Note[];
  /** Rows the library screen has selected; empty disables the selection scope. */
  selectedIds: readonly string[];
  /** The active collection, or null when the library shows all papers. */
  collection?: CollectionExportOption | null;
  notesStatus?: ExportNotesStatus;
  notesError?: string | null;
  onClose: () => void;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kilobytes = bytes / 1024;
  if (kilobytes < 1024) return `${kilobytes.toFixed(1)} KB`;
  return `${(kilobytes / 1024).toFixed(1)} MB`;
}

export function ExportDialog({
  sources,
  notes,
  selectedIds,
  collection = null,
  notesStatus = 'ready',
  notesError = null,
  onClose,
}: ExportDialogProps) {
  const [scopeKind, setScopeKind] = useState<ScopeKind>('library');
  const [format, setFormat] = useState<ExportFormat>('apa');
  const [phase, setPhase] = useState<Phase>({ status: 'idle' });

  const dialogRef = useRef<HTMLDivElement>(null);
  const baseId = useId();
  const titleId = `export-title-${baseId}`;
  const countId = `export-count-${baseId}`;
  const scopeName = `export-scope-${baseId}`;
  const formatName = `export-format-${baseId}`;

  // Focus moves in on open and returns to the trigger on close, like ImportDialog.
  useEffect(() => {
    const previous = document.activeElement;
    dialogRef.current?.focus();
    return () => {
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus();
    };
  }, []);

  const handleDialogKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (event.key !== 'Tab') return;

    const root = dialogRef.current;
    if (root === null) return;

    const focusable = Array.from(
      root.querySelectorAll<HTMLElement>(
        'button:not([disabled]), [href], input:not([disabled]), select, textarea, [tabindex]:not([tabindex="-1"])',
      ),
    ).filter((element) => element.offsetParent !== null || element === document.activeElement);

    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (first === undefined || last === undefined) return;

    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  };

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const scope = useMemo<ExportScope>(() => {
    if (scopeKind === 'selection') return { kind: 'selection', ids: [...selectedIds] };
    if (scopeKind === 'cited') return { kind: 'cited', noteIds: notes.map((note) => note.id) };
    if (scopeKind === 'collection') {
      return { kind: 'collection', ids: collection === null ? [] : [...collection.sourceIds] };
    }
    return { kind: 'library' };
  }, [scopeKind, selectedIds, notes, collection]);

  const count = useMemo(() => countFor(scope, sources, notes), [scope, sources, notes]);

  const scopeChoices = useMemo(() => {
    const collectionCount =
      collection === null
        ? 0
        : countFor({ kind: 'collection', ids: [...collection.sourceIds] }, sources, notes);

    const collectionHint =
      collection === null
        ? 'Select a collection in the library sidebar first.'
        : collection.sourceIds.length === 0
          ? `"${collection.name}" has no papers yet.`
          : collectionCount === 0
            ? `None of "${collection.name}" papers are in the current list.`
            : `Only the papers in "${collection.name}".`;

    const citedHint =
      notesStatus === 'loading'
        ? 'Loading notes…'
        : notesStatus === 'failed'
          ? `Notes could not be loaded${notesError === null ? '' : ` (${notesError})`}.`
          : notes.length === 0
            ? 'No notes yet.'
            : `Every key cited in ${notes.length === 1 ? '1 note' : `${notes.length} notes`}, without uncited sources.`;

    return [
      {
        kind: 'library' as const,
        label: 'Whole library',
        hint: 'Every source in the library.',
        count: countFor({ kind: 'library' }, sources, notes),
        disabled: false,
      },
      {
        kind: 'selection' as const,
        label: 'Selection',
        hint:
          selectedIds.length === 0
            ? 'Select a row in the library first.'
            : 'Only the selected rows.',
        count: countFor({ kind: 'selection', ids: [...selectedIds] }, sources, notes),
        disabled: selectedIds.length === 0,
      },
      {
        kind: 'collection' as const,
        label: collection === null ? 'Collection' : `Collection: ${collection.name}`,
        hint: collectionHint,
        count: collectionCount,
        disabled: collection === null || collection.sourceIds.length === 0 || collectionCount === 0,
      },
      {
        kind: 'cited' as const,
        label: 'Cited from notes',
        hint: citedHint,
        count: countFor({ kind: 'cited', noteIds: notes.map((note) => note.id) }, sources, notes),
        disabled: notesStatus !== 'ready' || notes.length === 0,
      },
    ];
  }, [sources, notes, notesStatus, notesError, selectedIds, collection]);

  const chooseScope = (next: ScopeKind): void => {
    setScopeKind(next);
    setPhase({ status: 'idle' });
  };

  const chooseFormat = (next: ExportFormat): void => {
    setFormat(next);
    setPhase({ status: 'idle' });
  };

  const start = async (): Promise<void> => {
    setPhase({ status: 'running' });
    try {
      const result = await runExport({ scope, sources, notes, format });
      setPhase({ status: 'done', result });
    } catch (caught) {
      setPhase({ status: 'failed', ...describeExportError(caught) });
    }
  };

  const busy = phase.status === 'running';
  const exportable = count > 0 && !busy;

  return (
    <div className="export-backdrop">
      <div
        ref={dialogRef}
        className="export-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={countId}
        tabIndex={-1}
        onKeyDown={handleDialogKeyDown}
      >
        <div className="export-dialog__head">
          <div>
            <h2 className="export-dialog__title" id={titleId}>
              Export references
            </h2>
          </div>
          <button
            type="button"
            className="export-dialog__close"
            onClick={onClose}
            aria-label="Close export dialog"
            title="Close"
          >
            <span aria-hidden="true">✕</span>
          </button>
        </div>

        <fieldset className="export-dialog__group">
          <legend className="export-dialog__legend">Scope</legend>
          <div className="export-dialog__options">
            {scopeChoices.map((choice) => (
              <label
                key={choice.kind}
                className={
                  choice.disabled
                    ? 'export-dialog__option export-dialog__option--disabled'
                    : 'export-dialog__option'
                }
              >
                <input
                  type="radio"
                  name={scopeName}
                  value={choice.kind}
                  checked={scopeKind === choice.kind}
                  disabled={choice.disabled}
                  onChange={() => chooseScope(choice.kind)}
                />
                <span className="export-dialog__option-body">
                  <span className="export-dialog__option-label">{choice.label}</span>
                  <span className="export-dialog__option-hint">{choice.hint}</span>
                </span>
                <span className="export-dialog__option-count mono">{choice.count}</span>
              </label>
            ))}
          </div>
        </fieldset>

        <fieldset className="export-dialog__group">
          <legend className="export-dialog__legend">Format</legend>
          <div className="export-dialog__options">
            {FORMAT_OPTIONS.map((option) => (
              <label key={option.id} className="export-dialog__option">
                <input
                  type="radio"
                  name={formatName}
                  value={option.id}
                  checked={format === option.id}
                  onChange={() => chooseFormat(option.id)}
                />
                <span className="export-dialog__option-body">
                  <span className="export-dialog__option-label">{option.label}</span>
                </span>
                <span className="export-dialog__option-count mono">.{option.extension}</span>
              </label>
            ))}
          </div>
        </fieldset>

        <p className="export-dialog__count" id={countId} role="status" aria-live="polite">
          <span className="meta-line">
            <span>
              {count} of {sources.length} {sources.length === 1 ? 'source' : 'sources'}
            </span>
            <span>{formatLabel(format)}</span>
          </span>
        </p>

        {count === 0 ? (
          <p className="export-dialog__hint">
            Nothing matches this scope, so there is nothing to write yet.
          </p>
        ) : null}

        {phase.status === 'done' ? (
          <div className="export-dialog__result" role="status">
            <span className="meta-line">
              <span>
                <strong>{phase.result.formatLabel}</strong>
              </span>
              <span>
                {phase.result.count} {phase.result.count === 1 ? 'item' : 'items'}
              </span>
              <span>{formatBytes(phase.result.byteSize)}</span>
              {phase.result.skipped > 0 ? (
                <span>
                  {phase.result.skipped} cited {phase.result.skipped === 1 ? 'key' : 'keys'} matched
                  no source
                </span>
              ) : null}
            </span>
            <span className="export-dialog__file mono">{phase.result.fileName}</span>
          </div>
        ) : null}

        {phase.status === 'failed' ? (
          <div className="export-dialog__error" role="alert">
            <span className="meta-line">
              <span>
                <code>{phase.code}</code>
              </span>
              <span>{phase.message}</span>
            </span>
            <button type="button" className="btn btn--sm" onClick={() => void start()}>
              Retry
            </button>
          </div>
        ) : null}

        <div className="export-dialog__actions">
          <span className="export-dialog__footnote">
            Esc closes this dialog. Export builds the whole file before it is saved.
          </span>
          <button
            type="button"
            className="btn btn--primary"
            onClick={() => void start()}
            disabled={!exportable}
          >
            {busy ? 'Exporting…' : 'Export'}
          </button>
        </div>
      </div>
    </div>
  );
}
