/**
 * Pure decisions for the reader document pane when the route names a paper.
 *
 * A routed paper is opened from the stored file, not from the demo article:
 * the pane reads the PDF once per source id, shows a loading state while it
 * does, and renders the typed failure instead of borrowing the sample text. The
 * sample stub is reserved for `/reader` and the sample paper id.
 */

/** Mirrors the reader's source lookup state without importing React state. */
export type ReaderSourceLookup = 'idle' | 'loading' | 'ready' | 'missing' | 'failed';

export type ReaderPdfStatus = 'idle' | 'loading' | 'ready' | 'error';

/**
 * What the document pane should render:
 * - `stub`       the offline sample article (`/reader`, `/reader/src-001`)
 * - `pdf`        a real pdf.js document
 * - `loading`    a routed paper's stored file is being read or opened
 * - `error`      a typed load failure (stored file or a manually picked file)
 * - `missing`    the id has no library row, so there is no file to read
 * - `unavailable` the library lookup itself failed
 */
export type ReaderDocumentView = 'stub' | 'pdf' | 'loading' | 'error' | 'missing' | 'unavailable';

export interface StoredPdfReadInput {
  /** True when the route carries a `:sourceId`. */
  routed: boolean;
  /** True for `/reader` and the sample paper id, which keep the demo text. */
  sample: boolean;
  lookup: ReaderSourceLookup;
  /** True once this source id's read was attempted, so it never loops. */
  alreadyAttempted: boolean;
}

/** Whether the reader should ask `readSourcePdf` for this route. */
export function shouldReadStoredPdf(input: StoredPdfReadInput): boolean {
  return input.routed && !input.sample && input.lookup === 'ready' && !input.alreadyAttempted;
}

export interface ReaderDocumentInput {
  routed: boolean;
  sample: boolean;
  lookup: ReaderSourceLookup;
  pdfStatus: ReaderPdfStatus;
}

/**
 * One view for both panes. A ready/loading/error PDF always wins, because a
 * manually opened file is the most recent user intent; otherwise the routed
 * source decides between the demo stub, a lookup state and a missing paper.
 */
export function readerDocumentView(input: ReaderDocumentInput): ReaderDocumentView {
  if (input.pdfStatus === 'ready') return 'pdf';
  if (input.pdfStatus === 'loading') return 'loading';
  if (input.pdfStatus === 'error') return 'error';
  if (!input.routed || input.sample) return 'stub';
  if (input.lookup === 'missing') return 'missing';
  if (input.lookup === 'failed') return 'unavailable';
  // `idle`/`loading`/`ready` all read as pending: the stored-file read starts
  // once the library lookup has answered.
  return 'loading';
}

export interface StoredPdfFailure {
  code: string;
  message: string;
}

function codeOf(error: unknown): string {
  if (typeof error === 'object' && error !== null) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string' && code.length > 0) return code;
  }
  return 'E_IO';
}

function messageOf(error: unknown): string | null {
  if (error instanceof Error && error.message.trim().length > 0) return error.message;
  return null;
}

/** Readable copy for a stored-file failure on either runtime. */
export function storedPdfFailureText(error: unknown, desktop: boolean): StoredPdfFailure {
  if (!desktop) {
    return {
      code: 'E_NOT_FOUND',
      message:
        "Stored PDFs open only in the desktop app. This browser preview cannot show the paper's file.",
    };
  }

  const code = codeOf(error);
  if (code === 'E_NOT_FOUND') {
    return {
      code,
      message: 'No stored PDF is attached to this paper. Import it again to attach the file.',
    };
  }

  return {
    code,
    message: messageOf(error) ?? 'The stored PDF could not be read.',
  };
}
