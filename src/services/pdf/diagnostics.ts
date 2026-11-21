/**
 * Low-text ("scanned") PDF diagnostics (TASKS M6-01).
 *
 * Text extraction runs in the renderer (`src/services/pdf/extract.ts`), so this
 * module takes the three counts it already has and asks the backend for the
 * verdict. Rust owns the threshold (`src-tauri/src/ingest/diagnostics.rs`);
 * `MIN_CHARS_PER_PAGE` and `densityFromCounts` below mirror it for browser mode,
 * where the `pdf_density_check` command does not exist.
 *
 * The verdict is a warning, never a failure: an import that produced a flagged
 * source still succeeded. `isLikelyScanned` is the one predicate the queue and
 * the reader share.
 */

import { IpcError, pdfDensityCheckPayloadSchema, type PdfDensity } from '../contracts';
import { invoke, isTauriRuntime } from '../ipc';

/** Mirrors `MIN_CHARS_PER_PAGE` in `src-tauri/src/ingest/diagnostics.rs`. */
export const MIN_CHARS_PER_PAGE = 100;

/** The counts pdf.js extraction already reports for one document. */
export interface PdfCounts {
  pages: number;
  textPages: number;
  totalChars: number;
}

/**
 * The shared threshold rule: no pages, or an average below
 * `MIN_CHARS_PER_PAGE`, means the PDF has no usable text layer.
 */
export function densityFromCounts(counts: PdfCounts): PdfDensity {
  const avgCharsPerPage = counts.pages === 0 ? 0 : counts.totalChars / counts.pages;
  const flagged = counts.pages === 0 || avgCharsPerPage < MIN_CHARS_PER_PAGE;

  return {
    pages: counts.pages,
    textPages: Math.min(counts.textPages, counts.pages),
    totalChars: counts.totalChars,
    avgCharsPerPage,
    flagged,
    threshold: MIN_CHARS_PER_PAGE,
    ...(flagged ? { code: 'E_PDF_NO_TEXT' as const } : {}),
  };
}

/** True when the document was flagged as likely scanned. */
export function isLikelyScanned(density: PdfDensity): boolean {
  return density.flagged;
}

/**
 * Asks the backend for the density verdict of one source.
 *
 * Desktop: the `pdf_density_check` command. Browser: the same rule is applied
 * locally, so `npm run dev` and browser tests keep the warning behaviour.
 *
 * @throws {IpcError} with `E_VALIDATION` for impossible counts.
 */
export async function checkPdfDensity(sourceId: string, counts: PdfCounts): Promise<PdfDensity> {
  const parsed = pdfDensityCheckPayloadSchema.safeParse({ sourceId, ...counts });
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw new IpcError({
      code: 'E_VALIDATION',
      message: first?.message ?? 'The PDF density counts are not valid.',
    });
  }

  if (!isTauriRuntime()) {
    return densityFromCounts(parsed.data);
  }

  return invoke<PdfDensity>('pdf_density_check', parsed.data);
}
