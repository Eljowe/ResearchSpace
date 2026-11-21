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
import { exportNote, noteSlug, type NoteExportSource } from '../lib/export/note';
import {
  buildExport,
  exportFileName,
  formatLabel,
  type ExportFormat,
  type ExportScope,
} from '../features/export/exportModel';
import { IpcError } from './contracts';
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

function errorCode(caught: unknown): string {
  if (caught instanceof ExportError) return caught.code;
  if (caught instanceof IpcError) return caught.code;
  return 'E_IO';
}

function errorMessage(caught: unknown): string {
  if (caught instanceof Error) return caught.message;
  return 'The export could not be written.';
}

/** Exposed so the dialog can render a failure strip without instanceof chains. */
export function describeExportError(caught: unknown): { code: string; message: string } {
  return { code: errorCode(caught), message: errorMessage(caught) };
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
  const built = buildExport(request.scope, request.sources, request.notes, request.format);
  if (built.count === 0) {
    throw new ExportError(
      'Nothing to export: the selected scope contains no sources. Choose another scope or add papers.',
    );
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
  const built = exportNote(request.note, request.sources);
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
