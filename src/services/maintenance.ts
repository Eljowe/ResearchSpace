/**
 * Purge of soft-deleted papers (Settings -> Storage).
 *
 * `source_delete` is soft: the row keeps `deleted_at` and its `sources/<id>/`
 * tree stays on disk. The summary reports what a purge would remove, and the
 * purge removes those rows and trees, returning bytes freed and per-id
 * failures so a retry can finish what is left.
 *
 * Both calls need the desktop app: the library database and files live in the
 * app data directory. Browser mode gets a typed `E_VALIDATION` error with the
 * exact sentence Settings shows, never an unregistered-command failure.
 */

import { IpcError, type DeletedSummary, type PurgeResult } from './contracts';
import { invoke, isTauriRuntime } from './ipc';

/** Shown by Settings when the renderer runs without the desktop shell. */
export const PURGE_NEEDS_DESKTOP_MESSAGE =
  'Purging deleted papers needs the desktop app; a browser has no library on disk.';

function needsDesktop(): IpcError {
  return new IpcError({
    code: 'E_VALIDATION',
    message: PURGE_NEEDS_DESKTOP_MESSAGE,
    details: { field: 'purge' },
  });
}

/**
 * Counts the soft-deleted sources and the bytes their files use.
 *
 * @throws {IpcError} with `E_VALIDATION` in browser mode.
 */
export async function deletedSourcesSummary(): Promise<DeletedSummary> {
  if (!isTauriRuntime()) throw needsDesktop();
  return invoke<DeletedSummary>('maintenance_deleted_summary');
}

/**
 * Permanently removes every soft-deleted source's row and `sources/<id>/` tree.
 *
 * A failure on one id does not stop the sweep; it comes back in `failed` and
 * the row stays, so calling again finishes it.
 *
 * @throws {IpcError} with `E_VALIDATION` in browser mode.
 */
export async function purgeDeletedSources(): Promise<PurgeResult> {
  if (!isTauriRuntime()) throw needsDesktop();
  return invoke<PurgeResult>('maintenance_purge');
}
