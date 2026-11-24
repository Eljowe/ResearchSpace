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
import { pdfPageCountVerdict } from '../lib/pdf/limits';
import { importPdf, importPdfInBrowser } from './import';
import { checkPdfDensity, isLikelyScanned, type PdfCounts } from './pdf/diagnostics';
import { loadExtraction } from './pdf/extractionCache';
import { countPdfPages } from './pdf/extract';
import { createPdfJsExtractor } from './pdf/extractor';
import { loadPdfJsHandle } from './pdf/render';
import type { ExtractionResult } from './pdf/schema';
import { indexSourceBody } from './search';
import { createBrowserByteStore, createByteStore, type FileStore, type PickedFile } from './store';
import { importFromUrl } from './urlImport';

/** Called once per job that reached a final state. */
export type QueueFinishedListener = (job: ImportJob) => void;

/** What one post-import extraction yields: the text and the density warning. */
export interface ImportAnalysis {
  /** The paper's `docText`; indexed for search when non-empty. */
  text: string;
  /** M6-01 scan warning or M6-12 page-count advisory, when one applies. */
  warning?: ImportWarning;
}

/** Seams for tests and for the browser fallback. */
export interface ImportQueueDeps {
  /** Desktop/local import; defaults to `services/import.importPdf`. */
  importPdf?: (path: string) => Promise<ImportResult>;
  /** Browser file import; defaults to `importPdfInBrowser` with the picked file. */
  importBrowserFile?: (file: PickedFile) => Promise<ImportResult>;
  /** URL import; defaults to `services/urlImport.importFromUrl`. */
  importUrl?: (url: string) => Promise<UrlImportResult>;
  /**
   * One extraction per successful import, reused for the density warning and
   * the search body. Defaults to loading the extraction cache (writing it on a
   * miss) and calling `pdf_density_check`; a thrown error is swallowed
   * (diagnostics and indexing must never turn a successful import into a
   * failure).
   */
  analyze?: (sourceId: string, file: PickedFile | undefined) => Promise<ImportAnalysis | undefined>;
  /**
   * Persists and indexes the extracted text. Defaults to the desktop
   * `source_fts_body_set` command, a no-op in a plain browser.
   */
  indexBody?: (sourceId: string, text: string) => Promise<void>;
  /**
   * Page count of a picked file's bytes, read before the import command runs.
   * Defaults to `countPdfPages` with the browser pdf.js handle; a thrown error
   * is treated as "unknown", so the import proceeds and reports its own failure.
   */
  countPages?: (bytes: Uint8Array) => Promise<number>;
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
  /**
   * Stops scheduling new jobs and releases listeners and picked bytes. The
   * in-flight job keeps its own file snapshot, so it still finishes and the
   * page still hears about it after the dialog closes.
   */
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

  /** One extraction after an import: the density warning and the body text. */
  const extractor = createPdfJsExtractor();
  const analyzeImport =
    deps.analyze ??
    (async (
      sourceId: string,
      file: PickedFile | undefined,
    ): Promise<ImportAnalysis | undefined> => {
      try {
        const bytes = file?.bytes ?? (await byteStore.read(sourceId));
        if (bytes.byteLength === 0) return undefined;
        const pdfjs = await loadPdfJsHandle();
        // The cache makes the second import of the same paper cheap, and a
        // written entry is what the reader opens later.
        const { extraction } = await loadExtraction({
          sourceId,
          bytes,
          extractor,
          extractOptions: { pdfjs },
        });
        const density = await checkPdfDensity(sourceId, countsOf(extraction));
        // Page count wins over the density verdict when both apply: the
        // M6-12 advisory is deterministic, and the row has one warning slot.
        const pageVerdict = pdfPageCountVerdict(extraction.layout.pageCount);
        return {
          text: extraction.docText,
          ...(pageVerdict.status === 'warn'
            ? { warning: 'large' as const }
            : isLikelyScanned(density)
              ? { warning: 'scanned' as const }
              : {}),
        };
      } catch {
        // Diagnostics and indexing are best effort: an unreadable file or a
        // failed check must not change the import's outcome.
        return undefined;
      }
    });

  const indexBodyText = deps.indexBody ?? indexSourceBody;

  const readPageCount =
    deps.countPages ??
    (async (bytes: Uint8Array): Promise<number> =>
      countPdfPages(bytes, { pdfjs: await loadPdfJsHandle() }));

  /**
   * The failure code when a picked file is over the page limit, else undefined.
   *
   * The check runs before the import command, so a refused document never gets
   * a source row (queue contract M1-08; TASKS M6-12). Only a picked file has
   * bytes here; a desktop path's bytes arrive with its import. A failed read
   * (corrupt or encrypted) returns undefined: the import path reports that
   * itself, and this check must not fail a file that imports fine.
   */
  const oversizedRefusal = async (file: PickedFile | undefined): Promise<string | undefined> => {
    if (file === undefined) return undefined;
    try {
      const verdict = pdfPageCountVerdict(await readPageCount(file.bytes));
      return verdict.status === 'refuse' ? 'E_PDF_TOO_LARGE' : undefined;
    } catch {
      return undefined;
    }
  };

  const notify = (): void => {
    for (const listener of listeners) listener(jobs);
  };

  const apply = (event: QueueEvent): void => {
    jobs = reduceQueue(jobs, event);
    notify();
  };

  /**
   * Drops picked bytes once a row can no longer run. A working row already
   * holds its own snapshot, but a queued row still needs them, and so does a
   * failed one: Retry re-runs it, and without its bytes the queue would fall
   * back to the desktop path with the file name as a path. Everything else is
   * settled and can release its memory.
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

  const run = async (job: ImportJob, file: PickedFile | undefined): Promise<QueueEvent> => {
    if (isUrl(job.pathOrUrl)) {
      return eventForUrl(job.id, await importUrlFile(job.pathOrUrl));
    }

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

        // Snapshot the picked bytes before any await: `dispose()` clears the
        // map, and this job must keep its file across the pre-check window.
        const file = files.get(jobId);
        try {
          const refusal = await oversizedRefusal(file);
          if (refusal !== undefined) {
            apply({ type: 'failed', jobId, errorCode: refusal });
          } else {
            const outcome = await run(started, file);
            apply(outcome);
            if (outcome.type === 'imported') {
              const analysis = await analyzeImport(outcome.sourceId, file);
              if (analysis?.warning !== undefined) {
                apply({ type: 'warned', jobId, reason: analysis.warning });
              }
              if (analysis !== undefined && analysis.text.length > 0) {
                try {
                  await indexBodyText(outcome.sourceId, analysis.text);
                } catch {
                  // Best effort: a failed index write must not turn a successful
                  // import into a failed job. The launch backfill heals stored
                  // text; a body that never reached the store stays absent.
                }
              }
            }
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
