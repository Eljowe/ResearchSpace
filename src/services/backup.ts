/**
 * Library backup and restore (TASKS M6-03).
 *
 * A backup is a plain folder on disk: `researchspace.db`, the `sources/` tree,
 * and a `backup.json` manifest. Restore keeps a `pre-restore-*` copy of the
 * library it replaced, whose path is returned so Settings can name it.
 *
 * Backup needs the desktop app: the library lives in the app data directory and
 * a browser has no filesystem for it. Browser mode gets a typed
 * `BackupNeedsDesktopError` rather than an unregistered-command failure.
 */

import {
  backupCreatePayloadSchema,
  backupListInPayloadSchema,
  backupRestoreFromPayloadSchema,
  backupRestorePayloadSchema,
  IpcError,
  type BackupInfo,
  type RestoreResult,
} from './contracts';
import { invoke, isTauriRuntime } from './ipc';

/** Shown by Settings when the renderer runs without the desktop shell. */
export const BACKUP_NEEDS_DESKTOP_MESSAGE =
  'Backups need the desktop app; a browser cannot reach the library on disk.';

/** A backup call attempted in browser mode. */
export class BackupNeedsDesktopError extends IpcError {
  constructor() {
    super({ code: 'E_VALIDATION', message: BACKUP_NEEDS_DESKTOP_MESSAGE });
    this.name = 'BackupNeedsDesktopError';
  }
}

function validationError(message: string): IpcError {
  return new IpcError({ code: 'E_VALIDATION', message });
}

/**
 * Writes a backup folder into `destination` and reports what was written.
 *
 * @throws {BackupNeedsDesktopError} in browser mode.
 * @throws {IpcError} with `E_VALIDATION` for a relative or empty path.
 */
export async function createBackup(destination: string): Promise<BackupInfo> {
  if (!isTauriRuntime()) throw new BackupNeedsDesktopError();

  const parsed = backupCreatePayloadSchema.safeParse({ destination });
  if (!parsed.success) {
    throw validationError('Choose an absolute folder for the backup.');
  }

  return invoke<BackupInfo>('backup_create', parsed.data);
}

/**
 * Restores the backup folder at `path` over the live library.
 *
 * The previous data is kept in `preRestorePath`, which the UI must show.
 *
 * @throws {BackupNeedsDesktopError} in browser mode.
 */
export async function restoreBackup(path: string): Promise<RestoreResult> {
  if (!isTauriRuntime()) throw new BackupNeedsDesktopError();

  const parsed = backupRestorePayloadSchema.safeParse({ path });
  if (!parsed.success) {
    throw validationError('Choose the absolute path of a backup folder.');
  }

  return invoke<RestoreResult>('backup_restore', parsed.data);
}

/**
 * Lists `researchspace-backup-*` folders inside the app data directory,
 * newest first.
 *
 * @throws {BackupNeedsDesktopError} in browser mode.
 */
export async function listBackups(): Promise<BackupInfo[]> {
  if (!isTauriRuntime()) throw new BackupNeedsDesktopError();
  return invoke<BackupInfo[]>('backup_list');
}

/**
 * Lists the backup folders directly inside a folder the user chose.
 *
 * Unlike `listBackups`, this folder must exist; the error names what is wrong
 * so Settings can show it next to the field. At most 200 entries come back.
 *
 * @throws {BackupNeedsDesktopError} in browser mode.
 * @throws {IpcError} with `E_VALIDATION` for a relative or empty path.
 */
export async function listBackupsIn(folder: string): Promise<BackupInfo[]> {
  if (!isTauriRuntime()) throw new BackupNeedsDesktopError();

  const parsed = backupListInPayloadSchema.safeParse({ folder });
  if (!parsed.success) {
    throw validationError('Choose the absolute folder that holds the backups.');
  }

  return invoke<BackupInfo[]>('backup_list_in', parsed.data);
}

/**
 * Restores the backup folder `name` directly inside `folder`.
 *
 * The swap and the safety copy are the same as `restoreBackup`; only the
 * location comes from the user's chosen folder.
 *
 * @throws {BackupNeedsDesktopError} in browser mode.
 * @throws {IpcError} with `E_VALIDATION` for a bad path or name.
 */
export async function restoreBackupFrom(folder: string, name: string): Promise<RestoreResult> {
  if (!isTauriRuntime()) throw new BackupNeedsDesktopError();

  const parsed = backupRestoreFromPayloadSchema.safeParse({ folder, name });
  if (!parsed.success) {
    throw validationError('Choose the backup folder and one backup inside it.');
  }

  return invoke<RestoreResult>('backup_restore_from', parsed.data);
}
