/**
 * PDF imports.
 *
 * In the desktop shell `importPdf` calls the Rust command, which validates the
 * path, streams a SHA-256, checks for duplicates, copies the file under
 * `sources/<id>/original.pdf`, and records both rows. In a plain browser there
 * is no filesystem to address by path, so the fallback keeps the existing
 * `FileStore` picker and the in-memory `ByteStore` working for `npm run dev`.
 */

import { IpcError, importPdfPayloadSchema, type ImportResult } from './contracts';
import { invoke, isTauriRuntime } from './ipc';
import {
  createBrowserByteStore,
  createBrowserFileStore,
  type ByteStore,
  type FileStore,
} from './store';

/** Seams for the browser fallback; tests replace them with fakes. */
export interface BrowserImportDeps {
  fileStore?: FileStore;
  byteStore?: ByteStore;
  /** Source id factory; defaults to a per-session counter. */
  newId?: () => string;
}

let browserImportCounter = 0;

function nextBrowserImportId(): string {
  browserImportCounter += 1;
  return `browser-import-${browserImportCounter}`;
}

/**
 * Imports one PDF. Desktop: a real file path. Browser: opens the file picker
 * and stores the chosen bytes in memory.
 *
 * @throws {IpcError} with `E_VALIDATION` for a bad path or a cancelled picker.
 */
export async function importPdf(path: string): Promise<ImportResult> {
  if (!isTauriRuntime()) {
    return importPdfInBrowser();
  }

  const payload = importPdfPayloadSchema.safeParse({ path });
  if (!payload.success) {
    throw new IpcError({
      code: 'E_VALIDATION',
      message: 'Enter an absolute path to a PDF file.',
    });
  }

  return invoke<ImportResult>('import_pdf', payload.data);
}

/**
 * Browser fallback: pick one PDF through `FileStore`, store its bytes, and
 * report the generated source id. Nothing leaves the page.
 */
export async function importPdfInBrowser(deps: BrowserImportDeps = {}): Promise<ImportResult> {
  const fileStore = deps.fileStore ?? createBrowserFileStore();
  const byteStore = deps.byteStore ?? createBrowserByteStore();
  const newId = deps.newId ?? nextBrowserImportId;

  const picked = await fileStore.pickFiles({ accept: 'application/pdf,.pdf', multiple: false });
  const file = picked[0];
  if (file === undefined) {
    throw new IpcError({
      code: 'E_VALIDATION',
      message: 'No PDF was selected.',
    });
  }

  const sourceId = newId();
  await byteStore.write(sourceId, file.bytes);
  return { status: 'imported', sourceId };
}
