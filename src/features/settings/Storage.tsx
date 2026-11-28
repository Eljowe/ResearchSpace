/**
 * Backup and restore panel (TASKS M6-03, UX 12 "Storage").
 *
 * A backup is a plain folder: `researchspace.db` + `sources/` + `backup.json`.
 * This panel writes one into a folder the user picks, lists the backups this
 * machine already holds, and restores one behind a confirmation that names the
 * `pre-restore-*` safety copy kept before the live library is replaced.
 *
 * In a browser there is no app data directory, so the panel states that backups
 * need the desktop app instead of showing a failed request (`BackupNeedsDesktopError`).
 */

import { useCallback, useEffect, useId, useRef, useState, type FormEvent, type JSX } from 'react';
import {
  BackupNeedsDesktopError,
  BACKUP_NEEDS_DESKTOP_MESSAGE,
  createBackup,
  listBackups,
  listBackupsIn,
  restoreBackup,
  restoreBackupFrom,
} from '../../services/backup';
import {
  PURGE_NEEDS_DESKTOP_MESSAGE,
  deletedSourcesSummary,
  purgeDeletedSources,
} from '../../services/maintenance';
import {
  ABSOLUTE_PATH_PATTERN,
  type BackupInfo,
  type DeletedSummary,
  type PurgeResult,
  type RestoreResult,
} from '../../services/contracts';
import { messageFor } from '../../lib/errors';
import { isTauriRuntime } from '../../services/ipc';

type ListState =
  | { status: 'loading' }
  | { status: 'ready'; backups: BackupInfo[] }
  | { status: 'failed'; message: string };

type FolderListState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'ready'; folder: string; backups: BackupInfo[] }
  | { status: 'failed'; folder: string; message: string };

type Activity = 'create' | 'list' | 'restore';

type LastResult =
  { kind: 'created'; info: BackupInfo } | { kind: 'restored'; result: RestoreResult };

type PurgeSummaryState =
  | { status: 'loading' }
  | { status: 'ready'; summary: DeletedSummary }
  | { status: 'failed'; message: string };

/** One restore target: an app-data entry, or a named entry inside a chosen folder. */
interface RestoreRequest {
  backup: BackupInfo;
  /** Null for `backup_list` / `backup_restore`; else the folder holding the entry. */
  folder: string | null;
}

/** The last path segment, which `backup_restore_from` names inside its folder. */
function folderName(path: string): string {
  const parts = path.split(/[\\/]/).filter((part) => part.length > 0);
  return parts[parts.length - 1] ?? path;
}

/** Browser mode gets the panel's own sentence; every other failure its message. */
function failureText(failure: unknown): string {
  return failure instanceof BackupNeedsDesktopError
    ? BACKUP_NEEDS_DESKTOP_MESSAGE
    : messageFor(failure);
}

interface BackupListProps {
  backups: BackupInfo[];
  /** Null for app-data entries; else the folder the restore names. */
  folder: string | null;
  disabled: boolean;
  /** Receives the row's Restore button so the confirmation can return focus to it. */
  onRestore: (request: RestoreRequest, trigger: HTMLButtonElement) => void;
}

/** One list of backup folders, shared by the app-data and chosen-folder sections. */
function BackupList({ backups, folder, disabled, onRestore }: BackupListProps) {
  return (
    <ul
      style={{
        listStyle: 'none',
        margin: '8px 0 0',
        padding: 0,
        display: 'grid',
        gap: 8,
      }}
    >
      {backups.map((backup) => (
        <li
          key={backup.path}
          style={{
            display: 'grid',
            gridTemplateColumns: 'minmax(0, 1fr) auto',
            alignItems: 'start',
            gap: 10,
            padding: '8px 10px',
            border: '1px solid var(--line)',
            borderRadius: 'var(--radius-md)',
            background: 'var(--panel-2)',
          }}
        >
          <div style={{ minWidth: 0 }}>
            <p
              className="mono"
              style={{
                margin: 0,
                fontSize: 12,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
              title={backup.path}
            >
              {backup.path}
            </p>
            <p className="field__hint" style={{ margin: 0 }}>
              <span className="meta-line">
                <span>{formatWhen(backup.createdAt)}</span>
                <span>{formatSize(backup.bytes)}</span>
                <span>
                  {backup.sources} {backup.sources === 1 ? 'source' : 'sources'}
                </span>
              </span>
            </p>
          </div>
          <button
            type="button"
            className="btn btn--sm"
            onClick={(event) => onRestore({ backup, folder }, event.currentTarget)}
            disabled={disabled}
            aria-label={`Restore backup ${backup.path}`}
          >
            Restore…
          </button>
        </li>
      ))}
    </ul>
  );
}

/** `1.4 MB` style; MySQLite pages and source PDFs are the only content. */
function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  return `${(kb / 1024).toFixed(1)} MB`;
}

/** ISO-8601 in, local, human-readable date out; an unparseable value passes through. */
function formatWhen(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString();
}

/** `No deleted papers.` or `3 deleted papers use 12.4 MB.` */
function purgeSummaryText(summary: DeletedSummary): string {
  if (summary.sources === 0) return 'No deleted papers.';
  const noun = summary.sources === 1 ? 'paper' : 'papers';
  const verb = summary.sources === 1 ? 'uses' : 'use';
  return `${summary.sources} deleted ${noun} ${verb} ${formatSize(summary.bytes)}.`;
}

/** `Purged 3 papers and freed 12.4 MB.` */
function purgeResultText(result: PurgeResult): string {
  return `Purged ${result.purged} ${result.purged === 1 ? 'paper' : 'papers'} and freed ${formatSize(result.bytesFreed)}.`;
}

export default function Storage({ active = true }: { active?: boolean }): JSX.Element {
  const desktop = isTauriRuntime();
  const baseId = useId();
  const destinationId = `${baseId}-destination`;
  const folderId = `${baseId}-folder`;
  const confirmTitleId = `${baseId}-restore-confirm`;
  const purgeHeadingId = `${baseId}-purge-heading`;
  const purgeConfirmId = `${baseId}-purge-confirm`;
  const purgeButtonRef = useRef<HTMLButtonElement>(null);
  const restoreCancelRef = useRef<HTMLButtonElement>(null);
  const restoreTriggerRef = useRef<HTMLButtonElement | null>(null);

  const [state, setState] = useState<ListState>(() =>
    isTauriRuntime() ? { status: 'loading' } : { status: 'ready', backups: [] },
  );
  const [destination, setDestination] = useState('');
  const [folder, setFolder] = useState('');
  const [folderState, setFolderState] = useState<FolderListState>({ status: 'idle' });
  const [folderPathError, setFolderPathError] = useState<string | null>(null);
  const [activity, setActivity] = useState<Activity | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [lastResult, setLastResult] = useState<LastResult | null>(null);
  const [pendingRestore, setPendingRestore] = useState<RestoreRequest | null>(null);

  const [deletedState, setDeletedState] = useState<PurgeSummaryState>(() =>
    isTauriRuntime()
      ? { status: 'loading' }
      : { status: 'ready', summary: { sources: 0, bytes: 0 } },
  );
  const [confirmingPurge, setConfirmingPurge] = useState(false);
  const [purging, setPurging] = useState(false);
  const [purgeError, setPurgeError] = useState<string | null>(null);
  const [purgeResult, setPurgeResult] = useState<PurgeResult | null>(null);

  const load = useCallback(async () => {
    if (!isTauriRuntime()) return;
    setState({ status: 'loading' });
    try {
      setState({ status: 'ready', backups: await listBackups() });
    } catch (failure) {
      setState({ status: 'failed', message: messageFor(failure) });
    }
  }, []);

  const loadFolder = useCallback(async (target: string) => {
    setFolderState({ status: 'loading' });
    try {
      setFolderState({ status: 'ready', folder: target, backups: await listBackupsIn(target) });
    } catch (failure) {
      setFolderState({ status: 'failed', folder: target, message: failureText(failure) });
    }
  }, []);

  const loadDeleted = useCallback(async () => {
    if (!isTauriRuntime()) return;
    setDeletedState({ status: 'loading' });
    try {
      setDeletedState({ status: 'ready', summary: await deletedSourcesSummary() });
    } catch (failure) {
      setDeletedState({ status: 'failed', message: messageFor(failure) });
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    void loadDeleted();
  }, [loadDeleted]);

  // The panel stays mounted after its first visit; refresh the reads that a
  // remount used to repeat when the tab is shown again.
  const wasActive = useRef(active);
  useEffect(() => {
    const resumed = active && !wasActive.current;
    wasActive.current = active;
    if (!resumed) return;
    void load();
    void loadDeleted();
  }, [active, load, loadDeleted]);

  const cancelPurge = useCallback(() => {
    setConfirmingPurge(false);
    purgeButtonRef.current?.focus();
  }, []);

  useEffect(() => {
    if (!confirmingPurge) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault();
        cancelPurge();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [confirmingPurge, cancelPurge]);

  const openRestore = useCallback((request: RestoreRequest, trigger: HTMLButtonElement) => {
    restoreTriggerRef.current = trigger;
    setPendingRestore(request);
  }, []);

  const closeRestore = useCallback(() => {
    setPendingRestore(null);
    const trigger = restoreTriggerRef.current;
    restoreTriggerRef.current = null;
    if (trigger !== null && trigger.isConnected) trigger.focus();
  }, []);

  // The confirmation names the backup and keeps the row's Restore button as the
  // way back, so focus starts on the safe action instead of the primary one.
  useEffect(() => {
    if (pendingRestore === null) return;
    restoreCancelRef.current?.focus();
  }, [pendingRestore]);

  useEffect(() => {
    if (pendingRestore === null) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault();
        closeRestore();
      }
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [pendingRestore, closeRestore]);

  const handleCreate = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    const target = destination.trim();
    if (target.length === 0 || activity !== null) return;

    setActivity('create');
    setError(null);
    setLastResult(null);
    setPendingRestore(null);
    try {
      const info = await createBackup(target);
      setLastResult({ kind: 'created', info });
      setDestination('');
      await load();
    } catch (failure) {
      setError(failureText(failure));
    } finally {
      setActivity(null);
    }
  };

  const handleListFolder = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    const target = folder.trim();
    if (target.length === 0 || activity !== null) return;

    setFolderPathError(null);
    if (!ABSOLUTE_PATH_PATTERN.test(target)) {
      setFolderPathError('Choose an absolute folder, such as D:\\researchSpace-backups.');
      return;
    }

    setActivity('list');
    try {
      await loadFolder(target);
    } finally {
      setActivity(null);
    }
  };

  const handleRestore = async (request: RestoreRequest): Promise<void> => {
    if (activity !== null) return;

    setActivity('restore');
    setError(null);
    setLastResult(null);
    try {
      const result =
        request.folder === null
          ? await restoreBackup(request.backup.path)
          : await restoreBackupFrom(request.folder, folderName(request.backup.path));
      setLastResult({ kind: 'restored', result });
      closeRestore();
      await load();
      if (request.folder !== null) await loadFolder(request.folder);
    } catch (failure) {
      setError(failureText(failure));
    } finally {
      setActivity(null);
    }
  };

  const handlePurge = async (): Promise<void> => {
    if (purging) return;

    setPurging(true);
    setConfirmingPurge(false);
    setPurgeError(null);
    setPurgeResult(null);
    try {
      setPurgeResult(await purgeDeletedSources());
      await loadDeleted();
    } catch (failure) {
      setPurgeError(messageFor(failure));
    } finally {
      setPurging(false);
    }
  };

  return (
    <div className="settings" style={{ marginTop: 14 }}>
      <section className="card settings__card" aria-labelledby={`${baseId}-heading`}>
        <h2 className="settings__card-title" id={`${baseId}-heading`}>
          Storage and backups
        </h2>
        <p className="settings__card-sub">
          Copy the library database and the sources folder into a folder you choose, then restore it
          later from there.
        </p>

        {!desktop ? (
          <p className="field__hint" role="status">
            {BACKUP_NEEDS_DESKTOP_MESSAGE}
          </p>
        ) : null}

        {desktop ? (
          <form onSubmit={(event) => void handleCreate(event)} style={{ marginTop: 12 }}>
            <div className="field">
              <label className="field__label" htmlFor={destinationId}>
                Backup folder
              </label>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                <input
                  id={destinationId}
                  className="input"
                  style={{ flex: 1, minWidth: 220 }}
                  value={destination}
                  onChange={(event) => setDestination(event.target.value)}
                  placeholder="D:\\researchSpace-backups"
                  autoComplete="off"
                  spellCheck={false}
                  disabled={activity !== null}
                />
                <button
                  type="submit"
                  className="btn btn--primary btn--sm"
                  disabled={activity !== null || destination.trim().length === 0}
                >
                  {activity === 'create' ? 'Creating…' : 'Create backup'}
                </button>
              </div>
              <span className="field__hint">
                An absolute folder path. The backup is a folder named{' '}
                <span className="mono">researchspace-backup-…</span> containing{' '}
                <span className="mono">researchspace.db</span>,{' '}
                <span className="mono">sources/</span> and <span className="mono">backup.json</span>
                .
              </span>
            </div>
          </form>
        ) : null}

        {error !== null ? (
          <div role="alert" style={{ marginTop: 12 }}>
            <p className="field__hint" style={{ color: 'var(--danger)' }}>
              {error}
            </p>
          </div>
        ) : null}

        {lastResult !== null ? (
          <div role="status" style={{ marginTop: 12 }}>
            {lastResult.kind === 'created' ? (
              <p className="field__hint" style={{ color: 'var(--accent-strong)' }}>
                <span className="meta-line">
                  <span>
                    Backup written to <span className="mono">{lastResult.info.path}</span>
                  </span>
                  <span>{formatSize(lastResult.info.bytes)}</span>
                  <span>
                    {lastResult.info.sources} {lastResult.info.sources === 1 ? 'source' : 'sources'}
                    .
                  </span>
                </span>
              </p>
            ) : (
              <p className="field__hint" style={{ color: 'var(--accent-strong)' }}>
                Restored {lastResult.result.sources}{' '}
                {lastResult.result.sources === 1 ? 'source' : 'sources'} from{' '}
                <span className="mono">{lastResult.result.restoredFrom}</span>. The replaced library
                is kept at <span className="mono">{lastResult.result.preRestorePath}</span>. Restart
                the app if any screen still shows the old library.
              </p>
            )}
          </div>
        ) : null}

        {desktop ? (
          <div style={{ marginTop: 18 }}>
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 8,
                flexWrap: 'wrap',
              }}
            >
              <h3 className="settings__card-title" style={{ fontSize: 14 }}>
                Backups on this machine
              </h3>
              <button
                type="button"
                className="btn btn--sm"
                onClick={() => void load()}
                disabled={activity !== null || state.status === 'loading'}
              >
                Refresh
              </button>
            </div>

            {state.status === 'loading' ? (
              <p className="key-meta" role="status">
                Looking for backups…
              </p>
            ) : null}

            {state.status === 'failed' ? (
              <div role="alert" style={{ marginTop: 8 }}>
                <p className="field__hint">{state.message}</p>
                <button
                  type="button"
                  className="btn btn--sm"
                  style={{ marginTop: 8 }}
                  onClick={() => void load()}
                >
                  Retry
                </button>
              </div>
            ) : null}

            {state.status === 'ready' && state.backups.length === 0 ? (
              <p className="key-meta">
                No backups yet. Choose a folder above and create the first one.
              </p>
            ) : null}

            {state.status === 'ready' && state.backups.length > 0 ? (
              <BackupList
                backups={state.backups}
                folder={null}
                disabled={activity !== null}
                onRestore={openRestore}
              />
            ) : null}
          </div>
        ) : null}

        {desktop ? (
          <div style={{ marginTop: 18, borderTop: '1px solid var(--line)', paddingTop: 14 }}>
            <h3 className="settings__card-title" style={{ fontSize: 14 }}>
              Backups in another folder
            </h3>
            <form onSubmit={(event) => void handleListFolder(event)} style={{ marginTop: 8 }}>
              <div className="field">
                <label className="field__label" htmlFor={folderId}>
                  Backup folder to browse
                </label>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  <input
                    id={folderId}
                    className="input"
                    style={{ flex: 1, minWidth: 220 }}
                    value={folder}
                    onChange={(event) => {
                      setFolder(event.target.value);
                      setFolderPathError(null);
                    }}
                    placeholder="D:\\researchSpace-backups"
                    autoComplete="off"
                    spellCheck={false}
                    aria-invalid={folderPathError !== null || undefined}
                    disabled={activity !== null}
                  />
                  <button
                    type="submit"
                    className="btn btn--sm"
                    disabled={activity !== null || folder.trim().length === 0}
                  >
                    {activity === 'list' ? 'Listing…' : 'List backups there'}
                  </button>
                </div>
                <span className="field__hint">
                  An absolute folder path. Each <span className="mono">researchspace-backup-…</span>{' '}
                  folder directly inside it is listed; nothing is copied.
                </span>
                {folderPathError === null ? null : (
                  <span className="field__hint" role="alert" style={{ color: 'var(--danger)' }}>
                    {folderPathError}
                  </span>
                )}
              </div>
            </form>

            {folderState.status === 'loading' ? (
              <p className="key-meta" role="status">
                Looking for backups…
              </p>
            ) : null}

            {folderState.status === 'failed' ? (
              <div role="alert" style={{ marginTop: 8 }}>
                <p className="field__hint">{folderState.message}</p>
                <button
                  type="button"
                  className="btn btn--sm"
                  style={{ marginTop: 8 }}
                  onClick={() => {
                    setFolderPathError(null);
                    void loadFolder(folderState.folder);
                  }}
                  disabled={activity !== null}
                >
                  Retry
                </button>
              </div>
            ) : null}

            {folderState.status === 'ready' && folderState.backups.length === 0 ? (
              <p className="key-meta" role="status">
                No backups found in <span className="mono">{folderState.folder}</span>.
              </p>
            ) : null}

            {folderState.status === 'ready' && folderState.backups.length > 0 ? (
              <BackupList
                backups={folderState.backups}
                folder={folderState.folder}
                disabled={activity !== null}
                onRestore={openRestore}
              />
            ) : null}
          </div>
        ) : null}

        {pendingRestore !== null ? (
          <div
            role="alertdialog"
            aria-labelledby={confirmTitleId}
            style={{
              marginTop: 14,
              padding: '10px 12px',
              border: '1px solid var(--warning)',
              borderRadius: 'var(--radius-md)',
              background: 'var(--panel-2)',
            }}
          >
            <p id={confirmTitleId} style={{ margin: 0, fontWeight: 600 }}>
              Restore this backup?
            </p>
            <p className="field__hint" style={{ marginTop: 6 }}>
              <span className="mono">{pendingRestore.backup.path}</span> replaces the current
              database and sources folder. Nothing is replaced until it has been read and checked.
              Before the swap, a safety copy of the current library is kept in a{' '}
              <span className="mono">pre-restore-…</span> folder in the app data directory; its
              exact path is shown when the restore finishes.
            </p>
            <div style={{ display: 'flex', gap: 8, marginTop: 10, flexWrap: 'wrap' }}>
              <button
                type="button"
                className="btn btn--primary btn--sm"
                onClick={() => void handleRestore(pendingRestore)}
                disabled={activity !== null}
              >
                {activity === 'restore' ? 'Restoring…' : 'Restore and keep a safety copy'}
              </button>
              <button
                ref={restoreCancelRef}
                type="button"
                className="btn btn--sm"
                onClick={closeRestore}
                disabled={activity !== null}
              >
                Cancel
              </button>
            </div>
          </div>
        ) : null}
      </section>

      <section
        className="card settings__card"
        aria-labelledby={purgeHeadingId}
        style={{ marginTop: 14 }}
      >
        <h2 className="settings__card-title" id={purgeHeadingId}>
          Deleted papers
        </h2>
        <p className="settings__card-sub">
          Papers you delete leave the library at once; their rows and files stay on disk until you
          purge them. Purging is permanent.
        </p>

        {!desktop ? (
          <p className="field__hint" role="status">
            {PURGE_NEEDS_DESKTOP_MESSAGE}
          </p>
        ) : null}

        {desktop && deletedState.status === 'loading' ? (
          <p className="key-meta" role="status">
            Reading deleted papers…
          </p>
        ) : null}

        {desktop && deletedState.status === 'failed' ? (
          <div role="alert" style={{ marginTop: 8 }}>
            <p className="field__hint">{deletedState.message}</p>
            <button
              type="button"
              className="btn btn--sm"
              style={{ marginTop: 8 }}
              onClick={() => void loadDeleted()}
              disabled={purging}
            >
              Try again
            </button>
          </div>
        ) : null}

        {desktop && deletedState.status === 'ready' ? (
          <>
            <p className="field__hint" style={{ marginTop: 8 }}>
              {purgeSummaryText(deletedState.summary)}
            </p>
            <button
              ref={purgeButtonRef}
              type="button"
              className="btn btn--sm"
              style={{ marginTop: 10 }}
              onClick={() => {
                setPurgeError(null);
                setPurgeResult(null);
                setConfirmingPurge(true);
              }}
              disabled={deletedState.summary.sources === 0 || purging}
            >
              Purge deleted papers
            </button>
          </>
        ) : null}

        {desktop && purging ? (
          <p className="key-meta" role="status" style={{ marginTop: 10 }}>
            Purging deleted papers…
          </p>
        ) : null}

        {confirmingPurge && deletedState.status === 'ready' ? (
          <div
            role="alertdialog"
            aria-labelledby={purgeConfirmId}
            style={{
              marginTop: 12,
              padding: '10px 12px',
              border: '1px solid var(--warning)',
              borderRadius: 'var(--radius-md)',
              background: 'var(--panel-2)',
            }}
          >
            <p id={purgeConfirmId} style={{ margin: 0, fontWeight: 600 }}>
              Purge {deletedState.summary.sources}{' '}
              {deletedState.summary.sources === 1 ? 'paper' : 'papers'}? This cannot be undone.
            </p>
            <div style={{ display: 'flex', gap: 8, marginTop: 10, flexWrap: 'wrap' }}>
              <button
                type="button"
                className="btn btn--primary btn--sm"
                onClick={() => void handlePurge()}
                disabled={purging}
              >
                {purging ? 'Purging…' : 'Purge'}
              </button>
              <button
                type="button"
                className="btn btn--sm"
                onClick={cancelPurge}
                disabled={purging}
              >
                Cancel
              </button>
            </div>
          </div>
        ) : null}

        {purgeError !== null ? (
          <div role="alert" style={{ marginTop: 12 }}>
            <p className="field__hint" style={{ color: 'var(--danger)' }}>
              {purgeError}
            </p>
            <button
              type="button"
              className="btn btn--sm"
              style={{ marginTop: 8 }}
              onClick={() => void handlePurge()}
              disabled={purging}
            >
              Try again
            </button>
          </div>
        ) : null}

        {purgeResult !== null ? (
          <div role="status" style={{ marginTop: 12 }}>
            {purgeResult.purged > 0 ? (
              <p className="field__hint" style={{ color: 'var(--accent-strong)' }}>
                {purgeResultText(purgeResult)}
              </p>
            ) : null}
            {purgeResult.purged === 0 && purgeResult.failed.length === 0 ? (
              <p className="field__hint">Nothing was left to purge.</p>
            ) : null}
            {purgeResult.failed.length > 0 ? (
              <>
                <p className="field__hint">
                  {purgeResult.failed.length} {purgeResult.failed.length === 1 ? 'paper' : 'papers'}{' '}
                  could not be purged; try again.
                </p>
                <ul style={{ margin: '6px 0 0', paddingLeft: 18 }}>
                  {purgeResult.failed.map((failure) => (
                    <li key={failure.sourceId} className="field__hint">
                      <span className="mono">{failure.sourceId}</span>: {failure.message}
                    </li>
                  ))}
                </ul>
              </>
            ) : null}
          </div>
        ) : null}
      </section>
    </div>
  );
}
