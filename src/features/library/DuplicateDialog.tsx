/**
 * Duplicate dialog (TASKS M1-03).
 *
 * Opened from an import result (same hash, or a same-DOI file) and from the
 * library's "Find duplicates" scan. The user can open the existing paper, merge
 * one row into another with an explicit keep choice, or link a second PDF to
 * the paper that already carries the DOI. Every action has idle, working, and
 * failed-with-Retry states; focus moves into the dialog and Esc closes it.
 */

import { useEffect, useId, useRef, useState } from 'react';
import type { Source } from '../../lib/db/types';
import type { DuplicateEntry } from './mergeModel';
import { IpcError } from '../../services/contracts';
import { isTauriRuntime } from '../../services/ipc';
import { linkSourceFile, mergeDuplicate } from '../../services/merge';

type Phase =
  | { status: 'idle' }
  | { status: 'working' }
  | { status: 'done'; message: string }
  | { status: 'failed'; code: string; message: string; action: 'merge' | 'link' };

export interface DuplicateDialogProps {
  entry: DuplicateEntry;
  sources: readonly Source[];
  onClose: () => void;
  /** Opens the existing paper's reader route. */
  onOpen: (sourceId: string) => void;
  /** Called after each successful merge, so the library can hide the loser. */
  onMerged: (keepId: string, absorbId: string) => void;
  onLinked?: (sourceId: string) => void;
}

function describeFailure(caught: unknown): { code: string; message: string } {
  if (caught instanceof IpcError) {
    return { code: caught.code, message: caught.message };
  }
  return {
    code: 'E_INTERNAL',
    message: caught instanceof Error ? caught.message : 'The request failed.',
  };
}

const dialogStyle = {
  display: 'flex',
  flexDirection: 'column' as const,
  gap: 14,
  width: 'min(560px, 100%)',
  maxHeight: 'calc(100vh - 48px)',
  padding: '18px 20px 16px',
  overflowY: 'auto' as const,
  border: '1px solid var(--line-strong)',
  borderRadius: 'var(--radius-lg)',
  background: 'var(--panel)',
  boxShadow: 'var(--shadow-card)',
};

const backdropStyle = {
  position: 'fixed' as const,
  inset: 0,
  zIndex: 60,
  display: 'grid',
  placeItems: 'center',
  padding: 24,
  overflowY: 'auto' as const,
  background: 'rgba(4, 6, 9, 0.62)',
};

export function DuplicateDialog({
  entry,
  sources,
  onClose,
  onOpen,
  onMerged,
  onLinked,
}: DuplicateDialogProps) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const baseId = useId();
  const titleId = `duplicate-title-${baseId}`;
  const bodyId = `duplicate-body-${baseId}`;
  const keepName = `duplicate-keep-${baseId}`;

  const [phase, setPhase] = useState<Phase>({ status: 'idle' });
  const [keepId, setKeepId] = useState(entry.kind === 'group' ? entry.keepId : entry.sourceId);
  const [mergedIds, setMergedIds] = useState<string[]>([]);
  const [path, setPath] = useState(entry.kind === 'same-doi' ? (entry.path ?? '') : '');

  useEffect(() => {
    dialogRef.current?.focus();
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const working = phase.status === 'working';

  const titleFor = (sourceId: string): string =>
    sources.find((source) => source.id === sourceId)?.title ?? sourceId;

  const groupIds = entry.kind === 'group' ? entry.ids : [];
  const pendingTargets =
    entry.kind === 'group'
      ? groupIds.filter((id) => id !== keepId && !mergedIds.includes(id))
      : entry.kind === 'same-hash'
        ? [entry.sourceId]
        : [];

  const runMerge = async (): Promise<void> => {
    if (entry.kind === 'same-doi') return;

    setPhase({ status: 'working' });
    try {
      if (entry.kind === 'same-hash') {
        // Nothing was inserted for the duplicate import; merging into the
        // existing paper is an idempotent confirmation.
        await mergeDuplicate(entry.sourceId, entry.sourceId);
        onMerged(entry.sourceId, entry.sourceId);
        setPhase({
          status: 'done',
          message: 'The file is already this paper’s stored copy; nothing else was merged.',
        });
        return;
      }

      if (pendingTargets.length === 0) {
        setPhase({ status: 'done', message: 'Nothing is left to merge.' });
        return;
      }

      let count = 0;
      for (const absorbId of pendingTargets) {
        await mergeDuplicate(keepId, absorbId);
        setMergedIds((previous) => [...previous, absorbId]);
        onMerged(keepId, absorbId);
        count += 1;
      }

      setPhase({
        status: 'done',
        message: count === 1 ? 'The duplicate was merged.' : `${count} duplicates were merged.`,
      });
    } catch (caught) {
      setPhase({ status: 'failed', ...describeFailure(caught), action: 'merge' });
    }
  };

  const runLink = async (): Promise<void> => {
    if (entry.kind !== 'same-doi') return;

    setPhase({ status: 'working' });
    try {
      const result = await linkSourceFile(entry.sourceId, path.trim());
      onLinked?.(entry.sourceId);
      setPhase({
        status: 'done',
        message: result.linked
          ? 'The PDF is now linked to this paper as a second file.'
          : 'The PDF is already linked to this paper.',
      });
    } catch (caught) {
      setPhase({ status: 'failed', ...describeFailure(caught), action: 'link' });
    }
  };

  const retry = (): void => {
    if (phase.status !== 'failed') return;
    if (phase.action === 'link') void runLink();
    else void runMerge();
  };

  const intro =
    entry.kind === 'same-hash'
      ? 'These file bytes already belong to a paper in the library.'
      : entry.kind === 'same-doi'
        ? 'This file describes a paper the library already holds. Link it as a second file instead of adding a duplicate.'
        : 'These papers share one DOI. Choose the row to keep; the others are merged into it.';

  return (
    <div style={backdropStyle}>
      <div
        ref={dialogRef}
        style={dialogStyle}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={bodyId}
        tabIndex={-1}
      >
        <div className="page__head" style={{ gap: 12, alignItems: 'flex-start' }}>
          <div>
            <p className="eyebrow">Duplicates</p>
            <h2 style={{ marginTop: 2, fontSize: 16, fontWeight: 640 }} id={titleId}>
              {entry.kind === 'same-hash'
                ? 'Already in library'
                : entry.kind === 'same-doi'
                  ? 'Link this file to the existing paper'
                  : 'Duplicate papers found'}
            </h2>
          </div>
          <button type="button" className="btn btn--sm" onClick={onClose}>
            Cancel
          </button>
        </div>

        <p className="field__hint" id={bodyId}>
          {intro}
        </p>

        {entry.kind === 'same-hash' ? (
          <p className="library-notice" role="status">
            <strong>{titleFor(entry.sourceId)}</strong> is already in the library.
          </p>
        ) : null}

        {entry.kind === 'same-doi' ? (
          <div className="field">
            <p style={{ margin: 0, fontWeight: 550 }}>{titleFor(entry.sourceId)}</p>
            {isTauriRuntime() ? (
              <>
                <label className="field__label" htmlFor={`${baseId}-path`}>
                  PDF path
                </label>
                <input
                  id={`${baseId}-path`}
                  className="input"
                  value={path}
                  onChange={(event) => setPath(event.target.value)}
                  placeholder={'C:\\Papers\\second-copy.pdf'}
                  autoComplete="off"
                  spellCheck={false}
                  disabled={working}
                />
                <p className="field__hint">
                  The file is copied into the paper’s folder and recorded as a second file.
                </p>
              </>
            ) : (
              <p className="field__hint">Linking a second PDF needs the desktop app.</p>
            )}
          </div>
        ) : null}

        {entry.kind === 'group' ? (
          <fieldset style={{ margin: 0, padding: 0, border: 0, minWidth: 0 }}>
            <legend className="field__label">Keep</legend>
            <div style={{ display: 'grid', gap: 6 }}>
              {groupIds.map((id) => (
                <label
                  key={id}
                  style={{
                    display: 'flex',
                    alignItems: 'flex-start',
                    gap: 9,
                    padding: '8px 10px',
                    border: '1px solid var(--line)',
                    borderRadius: 'var(--radius-md)',
                    background: 'var(--panel-2)',
                    cursor: 'pointer',
                  }}
                >
                  <input
                    type="radio"
                    name={keepName}
                    value={id}
                    checked={keepId === id}
                    disabled={working || mergedIds.includes(id)}
                    onChange={() => setKeepId(id)}
                  />
                  <span>
                    <span style={{ display: 'block', fontWeight: 550 }}>{titleFor(id)}</span>
                    <span className="field__hint" style={{ display: 'block' }}>
                      {id}
                      {mergedIds.includes(id) ? ' · merged' : ''}
                    </span>
                  </span>
                </label>
              ))}
            </div>
            <p className="field__hint" style={{ marginTop: 6 }}>
              The other {groupIds.length - 1} {groupIds.length === 2 ? 'row is' : 'rows are'} merged
              into the keeper; annotations, anchors, board nodes, notes, and collection membership
              move with it.
            </p>
          </fieldset>
        ) : null}

        {phase.status === 'done' ? (
          <p className="library-notice" role="status">
            {phase.message}
          </p>
        ) : null}

        {phase.status === 'failed' ? (
          <div className="library-notice" role="alert" style={{ borderColor: 'var(--danger)' }}>
            <span>
              <code>{phase.code}</code> · {phase.message}
            </span>
            <button type="button" className="btn btn--sm" onClick={retry} disabled={working}>
              Retry
            </button>
          </div>
        ) : null}

        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, flexWrap: 'wrap' }}>
          <button
            type="button"
            className="btn"
            onClick={() => onOpen(entry.kind === 'group' ? keepId : entry.sourceId)}
            disabled={working}
          >
            Open
          </button>
          {entry.kind === 'same-doi' ? (
            <button
              type="button"
              className="btn btn--primary"
              onClick={() => void runLink()}
              disabled={working || path.trim().length === 0 || !isTauriRuntime()}
            >
              {working ? 'Linking…' : 'Link file'}
            </button>
          ) : (
            <button
              type="button"
              className="btn btn--primary"
              onClick={() => void runMerge()}
              disabled={working}
            >
              {working ? 'Merging…' : 'Merge'}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
