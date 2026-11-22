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
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import type { Note, Source } from '../../lib/db/types';
import type { CslSourceRow } from '../../services/contracts';
import {
  describeExportError,
  exportSourcesCsl,
  pickExportPath,
  runExport,
  runNativeExport,
  type ExportRunResult,
} from '../../services/export';
import { isTauriRuntime } from '../../services/ipc';
import {
  countFor,
  countForCsl,
  exportFileName,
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
  /** Project whose live sources the desktop read is scoped to; absent means all. */
  projectId?: string;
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
  projectId,
  notesStatus = 'ready',
  notesError = null,
  onClose,
}: ExportDialogProps) {
  const desktop = useMemo(() => isTauriRuntime(), []);
  const [scopeKind, setScopeKind] = useState<ScopeKind>('library');
  const [format, setFormat] = useState<ExportFormat>('apa');
  const [phase, setPhase] = useState<Phase>({ status: 'idle' });

  /**
   * The desktop dialog exports from the full live library, not the filtered
   * list the screen is showing. The read happens once on open; a failure is a
   * typed strip with Retry, and browser mode keeps using the passed rows.
   */
  const [cslRows, setCslRows] = useState<CslSourceRow[] | null>(desktop ? null : []);
  const [cslStatus, setCslStatus] = useState<'loading' | 'ready' | 'failed'>(
    desktop ? 'loading' : 'ready',
  );
  const [cslError, setCslError] = useState<{ code: string; message: string } | null>(null);
  const [cslToken, setCslToken] = useState(0);

  useEffect(() => {
    if (!desktop) {
      setCslRows([]);
      setCslStatus('ready');
      setCslError(null);
      return undefined;
    }

    let cancelled = false;
    setCslStatus('loading');
    setCslError(null);

    exportSourcesCsl(projectId === undefined ? {} : { projectId })
      .then((rows) => {
        if (cancelled) return;
        setCslRows(rows);
        setCslStatus('ready');
      })
      .catch((caught: unknown) => {
        if (cancelled) return;
        setCslRows([]);
        setCslStatus('failed');
        setCslError(describeExportError(caught));
      });

    return () => {
      cancelled = true;
    };
  }, [desktop, projectId, cslToken]);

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

  const countScope = useCallback(
    (next: ExportScope): number => {
      if (!desktop) return countFor(next, sources, notes);
      return cslRows === null ? 0 : countForCsl(next, cslRows, notes);
    },
    [desktop, sources, notes, cslRows],
  );

  const count = useMemo(() => countScope(scope), [countScope, scope]);
  const totalSources = desktop ? (cslRows?.length ?? 0) : sources.length;

  const scopeChoices = useMemo(() => {
    const collectionCount =
      collection === null ? 0 : countScope({ kind: 'collection', ids: [...collection.sourceIds] });

    const collectionHint =
      collection === null
        ? 'Select a collection in the library sidebar first.'
        : collection.sourceIds.length === 0
          ? `"${collection.name}" has no papers yet.`
          : collectionCount === 0
            ? `None of "${collection.name}" papers are live in the library.`
            : desktop
              ? `Only the papers in "${collection.name}", even outside the current filter.`
              : `Only the papers in "${collection.name}".`;

    const citedHint =
      notesStatus === 'loading'
        ? 'Loading notes…'
        : notesStatus === 'failed'
          ? `Notes could not be loaded${notesError === null ? '' : ` (${notesError})`}.`
          : notes.length === 0
            ? 'No notes yet.'
            : `Every key cited in ${notes.length === 1 ? '1 note' : `${notes.length} notes`}${desktop ? ', even outside the current filter' : ''}, without uncited sources.`;

    return [
      {
        kind: 'library' as const,
        label: 'Whole library',
        hint: desktop
          ? 'Every live source, whatever the current filter.'
          : 'Every source in this session’s library.',
        count: countScope({ kind: 'library' }),
        disabled: false,
      },
      {
        kind: 'selection' as const,
        label: 'Selection',
        hint:
          selectedIds.length === 0
            ? 'Select a row in the library first.'
            : 'Only the selected rows.',
        count: countScope({ kind: 'selection', ids: [...selectedIds] }),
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
        count: countScope({ kind: 'cited', noteIds: notes.map((note) => note.id) }),
        disabled: notesStatus !== 'ready' || notes.length === 0,
      },
    ];
  }, [desktop, notes, notesStatus, notesError, selectedIds, collection, countScope]);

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
      if (desktop) {
        if (cslRows === null) {
          setPhase({ status: 'idle' });
          return;
        }

        const extension = FORMAT_OPTIONS.find((option) => option.id === format)?.extension ?? 'txt';
        const path = await pickExportPath(exportFileName(format), extension);
        if (path === null) {
          // Cancel is not a failure: no file exists and the dialog stays ready.
          setPhase({ status: 'idle' });
          return;
        }

        const result = await runNativeExport({ scope, rows: cslRows, notes, format, path });
        setPhase({ status: 'done', result });
        return;
      }

      const result = await runExport({ scope, sources, notes, format });
      setPhase({ status: 'done', result });
    } catch (caught) {
      setPhase({ status: 'failed', ...describeExportError(caught) });
    }
  };

  const busy = phase.status === 'running';
  const rowsReady = !desktop || cslStatus === 'ready';
  const exportable = rowsReady && count > 0 && !busy;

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
                <span className="export-dialog__option-count mono">
                  {cslStatus === 'loading' ? '…' : choice.count}
                </span>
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

        {cslStatus === 'loading' ? (
          <p className="export-dialog__hint" role="status">
            Reading the full library so the counts match the file…
          </p>
        ) : null}

        {cslStatus === 'failed' && cslError !== null ? (
          <div className="export-dialog__error" role="alert">
            <span className="meta-line">
              <span>
                <code>{cslError.code}</code>
              </span>
              <span>{cslError.message}</span>
            </span>
            <button
              type="button"
              className="btn btn--sm"
              onClick={() => setCslToken((token) => token + 1)}
            >
              Retry
            </button>
          </div>
        ) : null}

        <p className="export-dialog__count" id={countId} role="status" aria-live="polite">
          <span className="meta-line">
            {cslStatus === 'loading' ? (
              <span>Reading sources…</span>
            ) : (
              <span>
                {count} of {totalSources} {totalSources === 1 ? 'source' : 'sources'}
              </span>
            )}
            <span>{formatLabel(format)}</span>
          </span>
        </p>

        {count === 0 && cslStatus !== 'loading' ? (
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
            <span
              className="export-dialog__file mono"
              title={phase.result.path ?? phase.result.fileName}
            >
              {phase.result.path ?? phase.result.fileName}
            </span>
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
            {desktop
              ? 'Esc closes this dialog. Export builds the whole file, then writes it to the folder you choose.'
              : 'Esc closes this dialog. Export builds the whole file before your browser downloads it.'}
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
