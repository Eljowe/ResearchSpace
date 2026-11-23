/**
 * Export run service (TASKS M5-05, note export M3-07).
 *
 * One export is "built then saved": the pure model assembles the whole
 * document in memory, and only after that does the sink get a complete string.
 * A cancelled dialog therefore creates no file and no object URL, and a failed
 * build cannot leave a partial document behind. A note export builds both its
 * Markdown and its BibTeX before the first write, for the same reason.
 *
 * Browser build: `createBrowserFileStore().saveText` creates a Blob and its
 * object URL from the finished text and revokes the URL immediately.
 *
 * Seam: the Tauri atomic-write command (`docs/EXPORT.md` section 8: temp file,
 * fsync, rename, native save dialog) plugs in behind `ExportFileSink`; it will
 * replace the browser sink without changing the dialog or the model.
 */

import type { Note, Source } from '../lib/db/types';
import { errorLike, errorMessage } from '../lib/errors';
import { exportNote, noteSlug, type NoteExportSource } from '../lib/export/note';
import {
  buildExport,
  buildExportFromCsl,
  exportFileName,
  formatLabel,
  type ExportFormat,
  type ExportScope,
} from '../features/export/exportModel';
import {
  IpcError,
  exportSavePayloadSchema,
  type CslSourceRow,
  type ExportSaveResult,
} from './contracts';
import { invoke, isTauriRuntime } from './ipc';
import { createBrowserFileStore } from './store';

export interface ExportRequest {
  scope: ExportScope;
  sources: readonly Source[];
  notes: readonly Note[];
  format: ExportFormat;
}

export interface ExportRunResult {
  /** Name the sink saved under. */
  fileName: string;
  /** Absolute path when the desktop save dialog chose one; absent for a download. */
  path?: string;
  format: ExportFormat;
  formatLabel: string;
  /** Items included in the document. */
  count: number;
  /** Cited keys that matched no source; see `BuiltExport.skipped`. */
  skipped: number;
  /** UTF-8 size of the built document. */
  byteSize: number;
}

/** The one write the export path needs; the Tauri store replaces this later. */
export interface ExportFileSink {
  saveText(fileName: string, text: string): Promise<void>;
}

/**
 * An export that could not be produced. `E_EXPORT` is the documented code for
 * this path (`docs/EXPORT.md` section 10); it is app-level rather than a
 * command error until the Rust write command exists.
 */
export class ExportError extends Error {
  readonly code = 'E_EXPORT' as const;

  constructor(message: string) {
    super(message);
    this.name = 'ExportError';
  }
}

const EMPTY_SCOPE_MESSAGE =
  'Nothing to export: the selected scope contains no sources. Choose another scope or add papers.';

/** Exposed so the dialog can render a failure strip without instanceof chains. */
export function describeExportError(caught: unknown): { code: string; message: string } {
  const error = errorLike(caught);
  return { code: error.code, message: errorMessage(error) };
}
/**
 * Build and save one export.
 *
 * @throws {ExportError} `E_EXPORT` when the scope resolves to no sources; the
 * dialog disables the action for that case, so a direct call fails clearly.
 * @throws the sink's error (an `IpcError` from the Tauri store later).
 */
export async function runExport(
  request: ExportRequest,
  sink: ExportFileSink = createBrowserFileStore(),
  now: Date = new Date(),
): Promise<ExportRunResult> {
  const built = await buildExport(request.scope, request.sources, request.notes, request.format);
  if (built.count === 0) {
    throw new ExportError(EMPTY_SCOPE_MESSAGE);
  }

  const fileName = exportFileName(request.format, now);
  await sink.saveText(fileName, built.text);

  return {
    fileName,
    format: request.format,
    formatLabel: formatLabel(request.format),
    count: built.count,
    skipped: built.skipped,
    byteSize: new TextEncoder().encode(built.text).length,
  };
}

/* ------------------------------------------- desktop fidelity and native save */

/** Optional project filter for the CSL read; absent means the whole library. */
export interface CslExportScope {
  projectId?: string;
}

/** Browser fallback sentence for the full-CSL read. */
export const CSL_EXPORT_NEEDS_DESKTOP = 'Exporting full citation records needs the desktop app.';

/** Browser fallback sentence for the native write. */
export const SAVE_EXPORT_NEEDS_DESKTOP = 'Saving a file to a chosen folder needs the desktop app.';

/**
 * Every live source with its stored CSL record, optionally one project's.
 *
 * This is the export read model: unlike `sources_list`, it carries DOI, volume,
 * pages, publisher, type, abstract and URL, so a desktop export renders exactly
 * what the library stored. A browser has no database, so the typed fallback
 * says the app is needed rather than approximating from list rows.
 *
 * @throws {IpcError} `E_VALIDATION` in browser mode; the command's own code for
 * an unknown project (`E_NOT_FOUND`) or an unreadable database.
 */
export async function exportSourcesCsl(scope: CslExportScope = {}): Promise<CslSourceRow[]> {
  if (!isTauriRuntime()) {
    throw new IpcError({ code: 'E_VALIDATION', message: CSL_EXPORT_NEEDS_DESKTOP });
  }

  const payload: Record<string, string> = {};
  const projectId = scope.projectId?.trim();
  if (projectId !== undefined && projectId.length > 0) payload.projectId = projectId;

  return invoke<CslSourceRow[]>('sources_csl_list', payload);
}

/**
 * Writes one rendered export atomically to an absolute path chosen in the native
 * save dialog. The shell caps the UTF-8 body at 16 MiB and leaves an existing
 * file untouched when the write fails.
 *
 * @throws {IpcError} `E_VALIDATION` before sending or in browser mode, `E_IO`
 * when the file cannot be written.
 */
export async function saveExportFile(path: string, contents: string): Promise<ExportSaveResult> {
  if (!isTauriRuntime()) {
    throw new IpcError({ code: 'E_VALIDATION', message: SAVE_EXPORT_NEEDS_DESKTOP });
  }

  const parsed = exportSavePayloadSchema.safeParse({ path, contents });
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw new IpcError({
      code: 'E_VALIDATION',
      message: first?.message ?? 'The export path is not valid.',
      details: {
        issues: parsed.error.issues.map((issue) => ({
          path: issue.path.join('.'),
          code: issue.code,
        })),
      },
    });
  }

  return invoke<ExportSaveResult>('export_save', parsed.data);
}

/**
 * Opens the OS save dialog for one export and returns the chosen absolute path,
 * or null when the user cancels. A dialog that cannot open throws `E_IO` so a
 * broken picker never looks like a cancel.
 */
export async function pickExportPath(fileName: string, extension: string): Promise<string | null> {
  if (!isTauriRuntime()) return null;

  try {
    const { save } = await import('@tauri-apps/plugin-dialog');
    const chosen: unknown = await save({
      title: 'Export references',
      defaultPath: fileName,
      filters: [{ name: `${extension.toUpperCase()} file`, extensions: [extension] }],
    });
    return typeof chosen === 'string' && chosen.length > 0 ? chosen : null;
  } catch (error) {
    throw new IpcError({
      code: 'E_IO',
      message: 'The save dialog could not open.',
      details: { cause: errorLike(error).code },
    });
  }
}

/** The file name of an absolute path, for a Windows or POSIX spelling. */
function baseName(path: string): string {
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 1] ?? path;
}

export interface NativeExportRequest {
  scope: ExportScope;
  /** Every live source from `sources_csl_list`. */
  rows: readonly CslSourceRow[];
  notes: readonly Note[];
  format: ExportFormat;
  /** Absolute path chosen in the save dialog. */
  path: string;
}

/**
 * Build one export from full stored CSL, then write it to the chosen path.
 *
 * The document is complete before `export_save` runs, so a failed build leaves
 * no file and a failed write leaves any existing file untouched. The result
 * carries the real path and the shell's byte count, which is what the dialog
 * shows after a successful save.
 */
export async function runNativeExport(
  request: NativeExportRequest,
  save: (path: string, contents: string) => Promise<ExportSaveResult> = saveExportFile,
): Promise<ExportRunResult> {
  const built = await buildExportFromCsl(
    request.scope,
    request.rows,
    request.notes,
    request.format,
  );
  if (built.count === 0) {
    throw new ExportError(EMPTY_SCOPE_MESSAGE);
  }

  const saved = await save(request.path, built.text);

  return {
    fileName: baseName(saved.path),
    path: saved.path,
    format: request.format,
    formatLabel: formatLabel(request.format),
    count: built.count,
    skipped: built.skipped,
    byteSize: saved.bytes,
  };
}

/** One file of a note export: the name the sink used and its UTF-8 size. */
export interface NoteExportFile {
  fileName: string;
  byteSize: number;
}

export interface NoteExportRequest {
  /** The live editor title and body, including unsaved edits. */
  note: { title: string; body: string };
  /** The notes screen's citation sources, passed through unchanged. */
  sources: readonly NoteExportSource[];
}

export interface NoteExportRunResult {
  markdown: NoteExportFile;
  bibtex: NoteExportFile;
  /** Sources that made it into the references list and the `.bib`. */
  count: number;
  /** Cited keys with no source; reported, never fatal. */
  missingKeys: string[];
}

/**
 * Build and save one note's Markdown and cited-only BibTeX (TASKS M3-07).
 *
 * Both documents are built before either is written, so a build failure leaves
 * no file. A note that cites nothing still exports its body with an empty
 * `.bib`; unknown keys are returned in `missingKeys` rather than thrown.
 *
 * @throws the sink's error (an `IpcError` from the Tauri store later).
 */
export async function runNoteExport(
  request: NoteExportRequest,
  sink: ExportFileSink = createBrowserFileStore(),
): Promise<NoteExportRunResult> {
  const built = await exportNote(request.note, request.sources);
  const slug = noteSlug(request.note.title);
  const markdownName = `note-${slug}.md`;
  const bibtexName = `note-${slug}.bib`;

  await sink.saveText(markdownName, built.markdown);
  await sink.saveText(bibtexName, built.bibtex);

  return {
    markdown: {
      fileName: markdownName,
      byteSize: new TextEncoder().encode(built.markdown).length,
    },
    bibtex: {
      fileName: bibtexName,
      byteSize: new TextEncoder().encode(built.bibtex).length,
    },
    count: built.citedKeys.length - built.missingKeys.length,
    missingKeys: built.missingKeys,
  };
}
