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
  type QueueEvent,
  type QueueInput,
} from '../features/library/importQueueModel';
import { importPdf, importPdfInBrowser } from './import';
import { createBrowserByteStore, type FileStore, type PickedFile } from './store';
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
  /** Notification for each finished job, including failures and duplicates. */
  onFinished?: QueueFinishedListener;
}

/** A running queue. One instance per open import dialog. */
export interface ImportQueue {
  /** Current rows; the same array the listeners receive. */
  snapshot(): readonly ImportJob[];
  subscribe(listener: (jobs: readonly ImportJob[]) => void): () => void;
  /** Queues absolute PDF paths (desktop). */
  addPaths(paths: readonly string[]): void;
  /** Queues https URLs. */
  addUrls(urls: readonly string[]): void;
  /** Queues already-picked browser files. */
  addBrowserFiles(files: readonly PickedFile[]): void;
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
  const files = new Map<string, PickedFile>();
  const listeners = new Set<(jobs: readonly ImportJob[]) => void>();
  let running = false;
  let disposed = false;

  const notify = (): void => {
    for (const listener of listeners) listener(jobs);
  };

  const apply = (event: QueueEvent): void => {
    jobs = reduceQueue(jobs, event);
    notify();
  };

  /** Keeps picked bytes only for the in-flight job; everything else is done. */
  const forgetSettledFiles = (): void => {
    const live = new Set(jobs.filter((job) => job.status === 'working').map((job) => job.id));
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
          apply(await run(started));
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

    const planned = planQueue(inputs);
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

    addPaths(paths) {
      add(paths.map((path) => ({ pathOrUrl: path })));
    },

    addUrls(urls) {
      add(urls.map((url) => ({ pathOrUrl: url })));
    },

    addBrowserFiles(picked) {
      add(
        picked.map((file) => ({ pathOrUrl: file.name, name: file.name, bytes: file.size })),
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
