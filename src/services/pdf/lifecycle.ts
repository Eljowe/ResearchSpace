/**
 * Releasing a pdf.js document (SEC-01 / pdf.js 6).
 *
 * pdf.js 5 exposed `PDFDocumentProxy.destroy()`; 6 removed it and moved
 * teardown to `PDFDocumentLoadingTask.destroy()` (`proxy.loadingTask`). The
 * app's structural `PdfTextDocument` cannot depend on either build, so one
 * helper picks whichever the handle has: the task when present, the proxy's own
 * method otherwise. Every release in the app goes through this.
 */

/** The members teardown may live on, across pdf.js builds and test fakes. */
export interface PdfDocumentReleasable {
  readonly loadingTask?: { destroy?(): Promise<void> } | undefined;
  destroy?(): Promise<void>;
}

/**
 * Destroy the document and its worker. Best effort: a release failure must not
 * replace the result or error the caller already has.
 */
export async function releasePdfDocument(handle: PdfDocumentReleasable): Promise<void> {
  try {
    const task = handle.loadingTask;
    if (task?.destroy !== undefined) {
      await task.destroy();
      return;
    }
    await handle.destroy?.();
  } catch {
    // Releasing is best effort; the caller's outcome is already settled.
  }
}
