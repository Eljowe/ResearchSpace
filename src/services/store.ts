/**
 * Storage seams between the renderer and the local filesystem.
 *
 * There are two, deliberately separate:
 *
 * - `FileStore` opens file dialogs and reads the picked files into memory. It
 *   is browser-only for now (`LibraryPage` uses it to accept PDFs).
 * - `ByteStore` is the app-owned store under `<app_data_dir>/sources/<id>/`
 *   (`store_write` / `store_read` / `store_delete` in Rust). In the browser it
 *   falls back to an in-memory map so `npm run dev` keeps working.
 */

import { IpcError, storeWritePayloadSchema } from './contracts';
import { invoke, isTauriRuntime } from './ipc';

export interface PickedFile {
  name: string;
  size: number;
  mimeType: string;
  bytes: Uint8Array;
  lastModified: number;
}

export interface PickOptions {
  accept?: string;
  multiple?: boolean;
}

export interface FileStore {
  readonly kind: 'browser' | 'tauri';
  /** Resolves with the chosen files; an empty array when the user cancels. */
  pickFiles(options?: PickOptions): Promise<PickedFile[]>;
  readText(file: PickedFile): Promise<string>;
  /** Trigger a download / save dialog for generated text (exports). */
  saveText(fileName: string, text: string): Promise<void>;
}

const PDF_ACCEPT = 'application/pdf,.pdf';

function readFile(file: File): Promise<Uint8Array> {
  return file.arrayBuffer().then((buffer) => new Uint8Array(buffer));
}

export function createBrowserFileStore(doc: Document = document): FileStore {
  return {
    kind: 'browser',
    pickFiles(options: PickOptions = {}): Promise<PickedFile[]> {
      return new Promise((resolve) => {
        const input = doc.createElement('input');
        input.type = 'file';
        input.accept = options.accept ?? PDF_ACCEPT;
        input.multiple = options.multiple ?? true;
        input.style.display = 'none';
        doc.body.appendChild(input);

        const cleanup = (): void => {
          input.remove();
          window.removeEventListener('focus', onWindowFocus);
        };

        const onWindowFocus = (): void => {
          // Give the change event a tick to arrive after the dialog closes.
          window.setTimeout(() => {
            if (doc.body.contains(input)) {
              cleanup();
              resolve([]);
            }
          }, 300);
        };

        input.addEventListener('change', () => {
          const files = Array.from(input.files ?? []);
          void Promise.all(
            files.map(async (file) => ({
              name: file.name,
              size: file.size,
              mimeType: file.type,
              lastModified: file.lastModified,
              bytes: await readFile(file),
            })),
          ).then((picked) => {
            cleanup();
            resolve(picked);
          });
        });

        window.addEventListener('focus', onWindowFocus);
        input.click();
      });
    },

    async readText(file: PickedFile): Promise<string> {
      return new TextDecoder('utf-8').decode(file.bytes);
    },

    async saveText(fileName: string, text: string): Promise<void> {
      const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const link = doc.createElement('a');
      link.href = url;
      link.download = fileName;
      doc.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
    },
  };
}

/** Where `store_write` puts the bytes it is given, relative to the app data dir. */
export interface StoredFile {
  path: string;
}

/**
 * The app-owned byte store. One blob per id, at `sources/<id>/original.pdf`;
 * `delete` removes that source's whole directory and is idempotent.
 */
export interface ByteStore {
  readonly kind: 'browser' | 'tauri';
  write(id: string, bytes: Uint8Array): Promise<StoredFile>;
  read(id: string): Promise<Uint8Array>;
  delete(id: string): Promise<void>;
}

/** Browser-mode replacement for the on-disk store; cleared on reload. */
const memoryFiles = new Map<string, Uint8Array>();

function storedPath(id: string): string {
  return `sources/${id}/original.pdf`;
}

function assertStoreWrite(id: string, bytes: Uint8Array): void {
  if (storeWritePayloadSchema.safeParse({ id, bytes }).success) return;
  throw new IpcError({
    code: 'E_VALIDATION',
    message: 'A store write needs an id of 1-64 letters, digits, "-" or "_", and a Uint8Array.',
    details: { path: 'id' },
  });
}

function assertStoreId(id: string): void {
  if (storeWritePayloadSchema.shape.id.safeParse(id).success) return;
  throw new IpcError({
    code: 'E_VALIDATION',
    message: 'A store id must be 1-64 letters, digits, "-" or "_".',
    details: { path: 'id' },
  });
}

/** In-memory `ByteStore` used by `npm run dev` and browser tests. */
export function createBrowserByteStore(): ByteStore {
  return {
    kind: 'browser',
    async write(id: string, bytes: Uint8Array): Promise<StoredFile> {
      assertStoreWrite(id, bytes);
      memoryFiles.set(id, bytes.slice());
      return { path: storedPath(id) };
    },

    async read(id: string): Promise<Uint8Array> {
      assertStoreId(id);
      const stored = memoryFiles.get(id);
      if (stored === undefined) {
        throw new IpcError({
          code: 'E_NOT_FOUND',
          message: `No stored file at ${storedPath(id)}.`,
        });
      }
      return stored.slice();
    },

    async delete(id: string): Promise<void> {
      assertStoreId(id);
      // Matches Rust: deleting an id with no directory succeeds.
      memoryFiles.delete(id);
    },
  };
}

/** Desktop `ByteStore`; every call goes through the typed IPC boundary. */
export function createTauriByteStore(): ByteStore {
  return {
    kind: 'tauri',
    async write(id: string, bytes: Uint8Array): Promise<StoredFile> {
      assertStoreWrite(id, bytes);
      // Tauri 2 serialises command arguments as JSON, so `Uint8Array` travels as
      // a number array and arrives as `Vec<u8>`.
      return invoke<StoredFile>('store_write', { id, bytes: Array.from(bytes) });
    },

    read(id: string): Promise<Uint8Array> {
      assertStoreId(id);
      return invoke<Uint8Array>('store_read', { id });
    },

    async delete(id: string): Promise<void> {
      assertStoreId(id);
      await invoke<null>('store_delete', { id });
    },
  };
}

/** Picks the on-disk store in Tauri and the in-memory one in a plain browser. */
export function createByteStore(): ByteStore {
  return isTauriRuntime() ? createTauriByteStore() : createBrowserByteStore();
}

