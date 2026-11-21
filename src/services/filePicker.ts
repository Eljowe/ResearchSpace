/**
 * Native file picker seam for the import dialog.
 *
 * The desktop app opens the OS dialog through `@tauri-apps/plugin-dialog`; the
 * module is imported lazily so a plain browser bundle never loads it. Browser
 * mode resolves `[]` here because the dialog keeps its own hidden
 * `<input type="file">` flow, which needs `File` objects rather than paths.
 *
 * A dismissed dialog resolves `[]` and stays silent: picking files is a user
 * gesture, and cancelling is not an error. A dialog that cannot open at all
 * (plugin missing, permission denied) throws, because returning `[]` made a
 * broken picker indistinguishable from "the user changed their mind" and the
 * Browse button looked dead.
 */

import { errorLike } from '../lib/errors';
import { IpcError } from './contracts';
import { isTauriRuntime } from './ipc';

/** The dialog's filter: PDFs only, matching the drop zone and the path field. */
const PDF_FILTERS = [{ name: 'PDF documents', extensions: ['pdf'] }];

function toPaths(selection: unknown): string[] {
  if (typeof selection === 'string') return selection.length > 0 ? [selection] : [];
  if (!Array.isArray(selection)) return [];
  return selection.filter(
    (value): value is string => typeof value === 'string' && value.length > 0,
  );
}

/**
 * Opens the native picker for several PDFs and returns absolute paths.
 * Resolves `[]` in browser mode and on cancel.
 *
 * @throws {IpcError} `E_IO` when the picker cannot open. The message is the
 * app's own sentence; the plugin's error text can name a path and is only
 * reduced to its code.
 */
export async function pickPdfPaths(): Promise<string[]> {
  if (!isTauriRuntime()) return [];

  try {
    const { open } = await import('@tauri-apps/plugin-dialog');
    const selection: unknown = await open({
      multiple: true,
      directory: false,
      title: 'Choose PDF papers',
      filters: PDF_FILTERS,
    });
    return toPaths(selection);
  } catch (error) {
    throw new IpcError({
      code: 'E_IO',
      message: 'The file picker could not open.',
      details: { cause: errorLike(error).code },
    });
  }
}
