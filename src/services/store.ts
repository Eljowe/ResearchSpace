/**
 * File access seam. The browser implementation reads picked files into memory;
 * a Tauri implementation will swap in later without touching callers.
 */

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
