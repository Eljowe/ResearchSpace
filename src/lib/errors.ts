/**
 * One human sentence per error code (UX section 16).
 *
 * Pure: no React, no services, no I/O. Callers pass an object that carries a
 * `code` (`IpcError`, `ExportError`, `LlmProviderError`, a brief pipeline error)
 * and the mapper returns the sentence the UI shows.
 *
 * The optional `message` is deliberately never echoed. Command messages and
 * provider bodies can carry upstream text (an HTTP body, a file path, paper
 * text), and UX section 16 asks for a code plus a human line, not a raw body.
 * A call site that truly has app-authored extra text appends it itself.
 */

export interface ErrorLike {
  code: string;
  /** Accepted for call-site convenience; never rendered by this module. */
  message?: string;
}

const GENERIC_PREFIX = 'Something went wrong';

/**
 * Every code the UI can show: `COMMAND_ERROR_CODES` from the IPC contract plus
 * the app-level codes from PDF extraction, LLM providers, export and the brief
 * pipeline. Exported so the tests can prove the coverage.
 */
export const ERROR_MESSAGES: Readonly<Record<string, string>> = {
  E_VALIDATION: 'A value in the request is not valid. Check the form and try again.',
  E_IO: 'A file could not be read or written. Check the folder is available and try again.',
  E_NOT_FOUND: 'That item no longer exists. Refresh the list and try again.',
  E_INTERNAL:
    'The application hit an unexpected problem. Try again; the local log holds the detail.',
  E_METADATA_UPSTREAM:
    'The remote service refused or could not complete the request. If the site blocks the download, open the page in a browser and import the saved file.',
  E_PDF_CORRUPT: 'This file is not a readable PDF. Re-import it from a good copy.',
  E_PDF_NO_TEXT:
    'This PDF has no text layer, likely because it is scanned. Search and briefs need text, and this app can recognise it from the page images.',
  E_PDF_EMPTY: 'This file is empty, so there is nothing to read.',
  E_PDF_UNAVAILABLE: 'PDF handling is not available in this build.',
  E_PDF_LOAD: 'The PDF could not be opened. Re-import it and try again.',
  E_PDF_TOO_LARGE:
    'This PDF has more than 1,000 pages, the most this app extracts. Split the document, or open it in another reader.',
  E_PDF_RENDER: 'A page could not be drawn. Scroll back to it and try again.',
  E_PDF_TEXT: 'The page text layer could not be read. Re-import the file and try again.',
  E_LLM_AUTH: 'The provider rejected the API key. Check it in Settings and try again.',
  E_LLM_RATE_LIMIT: 'The provider is limiting requests. Wait a moment and retry.',
  E_LLM_TIMEOUT: 'The provider did not answer in time. Retry, or switch model in Settings.',
  E_LLM_SCHEMA:
    'The provider answered in a shape this app cannot use. Retry, or switch model in Settings.',
  E_LLM_TRUNCATED:
    'The provider answer was cut off at the output limit. Retry, or switch to a model with a larger output budget.',
  E_LLM_CONTEXT:
    'This paper is larger than the chosen model can take in one prompt. Choose a model with a larger context, or generate the brief per section once that option is available.',
  E_LLM_UPSTREAM:
    'The provider could not be reached or returned an error. Check the connection and try again.',
  E_LLM_PROVIDER: 'No usable model provider is configured. Choose one in Settings.',
  E_LLM_BUDGET:
    'The monthly budget has been reached. Raise it in Settings, or wait until next month.',
  E_EXPORT: 'The export could not be built. Choose another scope or format and try again.',
  E_BRIEF_SCHEMA: 'The brief did not match the expected shape, so nothing was shown. Retry.',
  E_BRIEF_QUOTE:
    'A claim quote did not match the source text, so the brief was rejected. Retry or switch model.',
  E_BRIEF_SECTION:
    'The brief named a section that was not in the prompt, so it was rejected. Retry.',
  E_BRIEF_INPUT:
    'This paper has no quotable text yet. Open a PDF with a text layer before generating.',
};

/** The sentence for a coded error; an unknown code still shows the code. */
export function errorMessage(error: ErrorLike): string {
  const known = ERROR_MESSAGES[error.code];
  if (known !== undefined) return known;
  return `${GENERIC_PREFIX} (${error.code}). Try again; the local log holds the detail.`;
}

/**
 * Narrows anything thrown into an `ErrorLike`. Only a string `code` is trusted;
 * everything else is `E_INTERNAL`. The `message` is carried through but never
 * rendered (see the module note).
 */
export function errorLike(value: unknown): ErrorLike {
  if (typeof value === 'object' && value !== null && 'code' in value) {
    // The cast is paired with the runtime checks below; no `any` involved.
    const candidate = value as { code: unknown; message?: unknown };
    if (typeof candidate.code === 'string' && candidate.code.length > 0) {
      return typeof candidate.message === 'string'
        ? { code: candidate.code, message: candidate.message }
        : { code: candidate.code };
    }
  }
  return { code: 'E_INTERNAL' };
}

/** The sentence for anything thrown, coded or not. */
export function messageFor(value: unknown): string {
  return errorMessage(errorLike(value));
}

/** `E_CODE: sentence`, for surfaces that already showed the code inline. */
export function describeError(value: unknown): string {
  const error = errorLike(value);
  return `${error.code}: ${errorMessage(error)}`;
}
