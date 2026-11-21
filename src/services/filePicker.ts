/**
 * Native file picker seam for the import dialog.
 *
 * The desktop app opens the OS dialog through `@tauri-apps/plugin-dialog`; the
 * module is imported lazily so a plain browser bundle never loads it. Browser
 * mode resolves `[]` here because the dialog keeps its own hidden
 * `<input type="file">` flow, which needs `File` objects rather than paths.
 *
 * Failures and cancel both resolve to `[]`: picking files is a user gesture, and
 * a dismissed or unavailable dialog is not an error the caller must handle.
 */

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
 * Resolves `[]` in browser mode, on cancel, and when the dialog fails.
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
  } catch {
    return [];
  }
}
