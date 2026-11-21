/**
 * The renderer half of the multi-file import queue (TASKS M1-08).
 *
 * The queue deliberately has no Rust command of its own: it drives the
 * commands that already exist, one job at a time (max 1 concurrent):
 *
 * - a local PDF goes through `import_pdf` (validate, hash, duplicate check,
 *   atomic copy, both rows in one transaction);
 * - a URL goes through `import_url` (fetch, caps, coverage of landing pages);
 * - in a plain browser, a picked file goes through `importPdfInBrowser`, the
 *   same in-memory path the single-file import used.
 *
 * Sequential execution is what makes cancel safe: the in-flight job is always
 * inside one transactional command, and the jobs behind it never started, so
 * cancelling leaves no partial source row.
 *
 * State transitions live in the pure reducer `importQueueModel.reduceQueue`;
 * this module only schedules work and reports failures.
 */

import type { ImportResult, UrlImportResult } from './contracts';
import { IpcError } from './contracts';
import {
  isUrl,
  nextJob,
  planQueue,
  reduceQueue,
  type ImportJob,
  type ImportWarning,
  type QueueEvent,
  type QueueInput,
} from '../features/library/importQueueModel';
import { importPdf, importPdfInBrowser } from './import';
import { checkPdfDensity, isLikelyScanned, type PdfCounts } from './pdf/diagnostics';
import { extractPaper } from './pdf/extract';
import { loadPdfJsHandle } from './pdf/render';
import type { ExtractionResult } from './pdf/schema';
import { createBrowserByteStore, createByteStore, type FileStore, type PickedFile } from './store';
import { importFromUrl } from './urlImport';

/** Called once per job that reached a final state. */
export type QueueFinishedListener = (job: ImportJob) => void;

/** Seams for tests and for the browser fallback. */
export interface ImportQueueDeps {
  /** Desktop/local import; defaults to `services/import.importPdf`. */
  importPdf?: (path: string) => Promise<ImportResult>;
  /** Browser file import; defaults to `importPdfInBrowser` with the picked file. */
  importBrowserFile?: (file: PickedFile) => Promise<ImportResult>;
  /** URL import; defaults to `services/urlImport.importFromUrl`. */
  importUrl?: (url: string) => Promise<UrlImportResult>;
  /**
   * Density check for one successful import. Defaults to extracting the PDF and
   * calling `pdf_density_check`; a thrown error is swallowed (a warning must
   * never turn a successful import into a failure).
   */
  checkDensity?: (
    sourceId: string,
    file: PickedFile | undefined,
  ) => Promise<ImportWarning | undefined>;
  /** Notification for each finished job, including failures and duplicates. */
  onFinished?: QueueFinishedListener;
}

/** A running queue. One instance per open import dialog. */
export interface ImportQueue {
  /** Current rows; the same array the listeners receive. */
  snapshot(): readonly ImportJob[];
  subscribe(listener: (jobs: readonly ImportJob[]) => void): () => void;
  /** Queues absolute PDF paths (desktop), filing them into `targetProjectId`. */
  addPaths(paths: readonly string[], targetProjectId?: string | null): void;
  /** Queues https URLs, filing them into `targetProjectId`. */
  addUrls(urls: readonly string[], targetProjectId?: string | null): void;
  /** Queues already-picked browser files, filing them into `targetProjectId`. */
  addBrowserFiles(files: readonly PickedFile[], targetProjectId?: string | null): void;
  /** Re-queues a failed job. */
  retry(jobId: string): void;
  /** Drops queued jobs; the in-flight job is allowed to finish. */
  cancel(): void;
  /** Stops scheduling new jobs and releases listeners. */
  dispose(): void;
}

/** A `FileStore` that hands back one already-picked file. */
function fixedFileStore(file: PickedFile): FileStore {
  return {
    kind: 'browser',
    pickFiles: () => Promise.resolve([file]),
    readText: (picked) => Promise.resolve(new TextDecoder('utf-8').decode(picked.bytes)),
    saveText: () => Promise.resolve(),
  };
}

function errorCodeOf(error: unknown): string {
  return error instanceof IpcError ? error.code : 'E_INTERNAL';
}

/** The counts M6-01's threshold consumes, from one extraction result. */
function countsOf(extraction: ExtractionResult): PdfCounts {
  return {
    pages: extraction.layout.pageCount,
    textPages: extraction.pages.filter((range) => range.charEnd > range.charStart).length,
    totalChars: extraction.docText.length,
  };
}

function eventFor(jobId: string, result: ImportResult): QueueEvent {
  return result.status === 'duplicate'
    ? { type: 'duplicate', jobId, sourceId: result.sourceId }
    : { type: 'imported', jobId, sourceId: result.sourceId };
}

function eventForUrl(jobId: string, result: UrlImportResult): QueueEvent {
  switch (result.kind) {
    case 'metadata-only':
      // A citation row is a successful import, just without a file.
      return { type: 'imported', jobId, sourceId: result.sourceId };
    case 'duplicate':
      return { type: 'duplicate', jobId, sourceId: result.sourceId };
    case 'pdf':
      return result.status === 'duplicate'
        ? { type: 'duplicate', jobId, sourceId: result.sourceId }
        : { type: 'imported', jobId, sourceId: result.sourceId };
  }
}

export function createImportQueue(deps: ImportQueueDeps = {}): ImportQueue {
  const importFile = deps.importPdf ?? importPdf;
  const importUrlFile = deps.importUrl ?? importFromUrl;
  const browserBytes = createBrowserByteStore();
  const importBrowserFile =
    deps.importBrowserFile ??
    ((file: PickedFile) =>
      importPdfInBrowser({ fileStore: fixedFileStore(file), byteStore: browserBytes }));

  let jobs: ImportJob[] = [];
  // Monotonic across the queue's life, not `jobs.length`: cancel removes queued
  // rows, so a later add would otherwise reuse an id index that a row (or a
  // listener's captured key) already used.
  let plannedTotal = 0;
  const files = new Map<string, PickedFile>();
  const byteStore = createByteStore();
  const listeners = new Set<(jobs: readonly ImportJob[]) => void>();
  let running = false;
  let disposed = false;

  /** The M6-01 density check after an import; never throws. */
  const densityOf =
    deps.checkDensity ??
    (async (sourceId: string, file: PickedFile | undefined) => {
      try {
        const bytes = file?.bytes ?? (await byteStore.read(sourceId));
        if (bytes.byteLength === 0) return undefined;
        const pdfjs = await loadPdfJsHandle();
        const extraction = await extractPaper(bytes, { pdfjs });
        const density = await checkPdfDensity(sourceId, countsOf(extraction));
        return isLikelyScanned(density) ? 'scanned' : undefined;
      } catch {
        // Diagnostics is best effort: an unreadable file or a failed check must
        // not change the import's outcome.
        return undefined;
      }
    });

  const notify = (): void => {
    for (const listener of listeners) listener(jobs);
  };

  const apply = (event: QueueEvent): void => {
    jobs = reduceQueue(jobs, event);
    notify();
  };

  /**
   * Drops picked bytes once a row can no longer run. A working or queued row
   * still needs them, and so does a failed one: Retry re-runs it, and without
   * its bytes the queue would fall back to the desktop path with the file name
   * as a path. Everything else is settled and can release its memory.
   */
  const forgetSettledFiles = (): void => {
    const live = new Set(
      jobs
        .filter(
          (job) => job.status === 'queued' || job.status === 'working' || job.status === 'failed',
        )
        .map((job) => job.id),
    );
    for (const id of [...files.keys()]) {
      if (!live.has(id)) files.delete(id);
    }
  };

  const run = async (job: ImportJob): Promise<QueueEvent> => {
    if (isUrl(job.pathOrUrl)) {
      return eventForUrl(job.id, await importUrlFile(job.pathOrUrl));
    }

    const file = files.get(job.id);
    const result =
      file === undefined ? await importFile(job.pathOrUrl) : await importBrowserFile(file);
    return eventFor(job.id, result);
  };

  const pump = async (): Promise<void> => {
    if (running) return;
    running = true;

    try {
      while (!disposed) {
        const queued = nextJob(jobs);
        if (queued === undefined) break;

        const jobId = queued.id;
        apply({ type: 'start', jobId });

        const started = jobs.find((job) => job.id === jobId);
        if (started === undefined || started.status !== 'working') break;

        try {
          const outcome = await run(started);
          apply(outcome);
          if (outcome.type === 'imported') {
            const warning = await densityOf(outcome.sourceId, files.get(jobId));
            if (warning !== undefined) apply({ type: 'warned', jobId, reason: warning });
          }
        } catch (error) {
          apply({ type: 'failed', jobId, errorCode: errorCodeOf(error) });
        }

        forgetSettledFiles();
        const finished = jobs.find((job) => job.id === jobId);
        if (
          finished !== undefined &&
          finished.status !== 'queued' &&
          finished.status !== 'working'
        ) {
          deps.onFinished?.(finished);
        }
      }
    } finally {
      running = false;
    }
  };

  const add = (inputs: readonly QueueInput[], picked: readonly PickedFile[] = []): void => {
    if (disposed) return;

    const planned = planQueue(inputs, plannedTotal);
    plannedTotal += planned.length;
    planned.forEach((job, index) => {
      const file = picked[index];
      if (file !== undefined) files.set(job.id, file);
    });

    if (planned.length === 0) return;

    jobs = [...jobs, ...planned];
    notify();
    void pump();
  };

  return {
    snapshot: () => jobs,

    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    addPaths(paths, targetProjectId = null) {
      add(paths.map((path) => ({ pathOrUrl: path, targetProjectId })));
    },

    addUrls(urls, targetProjectId = null) {
      add(urls.map((url) => ({ pathOrUrl: url, targetProjectId })));
    },

    addBrowserFiles(picked, targetProjectId = null) {
      add(
        picked.map((file) => ({
          pathOrUrl: file.name,
          name: file.name,
          bytes: file.size,
          targetProjectId,
        })),
        picked,
      );
    },

    retry(jobId) {
      apply({ type: 'retry', jobId });
      void pump();
    },

    cancel() {
      apply({ type: 'cancel' });
      forgetSettledFiles();
    },

    dispose() {
      disposed = true;
      listeners.clear();
      files.clear();
    },
  };
}
