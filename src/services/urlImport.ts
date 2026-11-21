/**
 * URL import: direct PDF links and landing pages (TASKS M1-09).
 *
 * Desktop: `import_url` in `src-tauri/src/commands/import_queue.rs` fetches the
 * URL (https only, 15 s timeout, five redirects, 25 MB PDF / 5 MB HTML caps),
 * extracts `citation_*` tags from a landing page, and then either imports the
 * PDF through the normal pipeline or records a source row without a file.
 *
 * Browser: there is no fetcher behind the renderer, so the call fails with a
 * clear typed error instead of pretending to import.
 */

import {
  IpcError,
  importUrlPayloadSchema,
  type ImportUrlPayload,
  type UrlImportResult,
} from './contracts';
import { invoke, isTauriRuntime } from './ipc';

function payloadError(error: {
  issues: ReadonlyArray<{ path: PropertyKey[]; message: string }>;
}): IpcError {
  const first = error.issues[0];
  return new IpcError({
    code: 'E_VALIDATION',
    message: first?.message ?? 'Enter an https:// URL.',
    details: {
      issues: error.issues.map((issue) => ({
        path: issue.path.join('.'),
        code: 'invalid',
      })),
    },
  });
}

/**
 * Imports one https URL.
 *
 * @throws {IpcError} `E_VALIDATION` for a bad URL, `E_PDF_CORRUPT` when the URL
 * returns something that is not a readable PDF, `E_IO` for a failed download,
 * `E_NOT_FOUND` for a 404/410. In a plain browser: `E_VALIDATION` with
 * "URL import needs the desktop app."
 */
export async function importFromUrl(url: string): Promise<UrlImportResult> {
  const parsed = importUrlPayloadSchema.safeParse({ url } satisfies ImportUrlPayload);
  if (!parsed.success) {
    throw payloadError(parsed.error);
  }

  if (!isTauriRuntime()) {
    throw new IpcError({
      code: 'E_VALIDATION',
      message: 'URL import needs the desktop app.',
      details: { field: 'url' },
    });
  }

  return invoke<UrlImportResult>('import_url', parsed.data);
}
