/**
 * The renderer-facing OCR engine (M8-01).
 *
 * `createOcrEngine` owns exactly one transport — the in-process recogniser,
 * which runs on this thread in the browser and in Node — and serialises
 * recognitions through it. tesseract.js creates its own dedicated worker, so
 * the engine keeps a queue rather than a worker of its own: wrapping tesseract
 * in a second worker makes the tesseract worker nested, and the packaged
 * WebView2 cannot resolve the asset URLs of a worker spawned from a dedicated
 * worker (BL-OCR). tesseract keeps one API instance, so concurrent calls would
 * cross their output; the queue is the contract, not an optimisation.
 *
 * Failure rules:
 *  - a start-up or recognition failure rejects the active job, drains the
 *    queue and makes every later call fail with the same `OcrError`; no promise
 *    is left hanging.
 *  - `dispose()` rejects everything pending with `E_OCR_DISPOSED`, terminates
 *    the recogniser and refuses later work.
 *  - an aborted job is rejected at once with `E_OCR_ABORTED`. tesseract cannot
 *    cancel mid-page, so the recogniser finishes that page and its result is
 *    discarded before the next queued job starts.
 */

import type { OcrBitmap, OcrPageResult, OcrProgress } from '../../lib/ocr/types';
import { errorDetail, OcrError } from './errors';
import { ocrBitmapSchema } from './protocol';
import { createOcrRecognizer } from './recognize';

/** `public/ocr/` is the copied runtime; sync-ocr-assets.mjs fills it. */
export const DEFAULT_OCR_ASSET_BASE = '/ocr/';

const DEFAULT_LANGS = ['eng'];

export interface OcrEngineOptions {
  /** Tesseract language codes; defaults to `['eng']`. */
  readonly langs?: readonly string[];
  /** Local directory holding the OCR runtime; defaults to `/ocr/`. */
  readonly assetBase?: string;
  /** Progress for engine start-up and the active page. */
  readonly logger?: (progress: OcrProgress) => void;
}

export interface OcrEngine {
  recognizePage(bitmap: OcrBitmap, signal?: AbortSignal): Promise<OcrPageResult>;
  dispose(): void;
}

interface OcrTransportHandlers {
  readonly onProgress: (progress: OcrProgress) => void;
  readonly onFatal: (error: OcrError) => void;
}

interface OcrTransport {
  recognize(id: number, bitmap: OcrBitmap): Promise<OcrPageResult>;
  dispose(): void;
}

interface Job {
  readonly id: number;
  readonly bitmap: OcrBitmap;
  readonly resolve: (result: OcrPageResult) => void;
  readonly reject: (error: OcrError) => void;
  readonly signal: AbortSignal | undefined;
  cleanup: () => void;
  settled: boolean;
}

function asOcrError(error: unknown): OcrError {
  if (error instanceof OcrError) return error;
  return new OcrError('E_OCR_WORKER', errorDetail(error), { cause: error });
}

/**
 * The recogniser runs on this thread. tesseract's own worker does the
 * recognition; this transport only serialises calls and keeps the engine
 * constructor cheap by starting the recogniser on first use.
 */
function createRecognizerTransport(
  langs: readonly string[],
  assetBase: string,
  handlers: OcrTransportHandlers,
): OcrTransport {
  const ready = createOcrRecognizer({ langs, assetBase, logger: handlers.onProgress });
  // Creation failures surface through `recognize`; this handler keeps Node from
  // reporting an unhandled rejection before the first call arrives.
  void ready.catch(() => undefined);

  let disposed = false;

  return {
    async recognize(_id, bitmap) {
      if (disposed) throw new OcrError('E_OCR_DISPOSED', 'the OCR engine has been disposed');
      const recognizer = await ready;
      return recognizer.recognize(bitmap);
    },

    dispose() {
      disposed = true;
      void ready.then((recognizer) => recognizer.dispose()).catch(() => undefined);
    },
  };
}

export function createOcrEngine(options: OcrEngineOptions = {}): OcrEngine {
  const langs =
    options.langs !== undefined && options.langs.length > 0 ? [...options.langs] : DEFAULT_LANGS;
  const assetBase = options.assetBase ?? DEFAULT_OCR_ASSET_BASE;

  let transport: OcrTransport | null = null;
  let fatal: OcrError | null = null;
  let disposed = false;
  let active: Job | null = null;
  let nextId = 1;
  const queue: Job[] = [];

  const settle = (job: Job, error: OcrError): void => {
    if (job.settled) return;
    job.settled = true;
    job.cleanup();
    job.cleanup = () => undefined;
    job.reject(error);
  };

  const failAll = (error: OcrError): void => {
    if (active !== null) {
      const job = active;
      active = null;
      settle(job, error);
    }
    for (const job of queue.splice(0, queue.length)) settle(job, error);
  };

  const onFatal = (error: OcrError): void => {
    fatal = error;
    transport = null;
    failAll(error);
  };

  const ensureTransport = (): OcrTransport => {
    if (transport !== null) return transport;
    const handlers: OcrTransportHandlers = {
      onProgress: (progress) => options.logger?.(progress),
      onFatal,
    };
    transport = createRecognizerTransport(langs, assetBase, handlers);
    return transport;
  };

  const pump = (): void => {
    if (disposed || fatal !== null || active !== null) return;
    const job = queue.shift();
    if (job === undefined) return;
    if (job.settled) {
      pump();
      return;
    }

    active = job;
    let call: Promise<OcrPageResult>;
    try {
      call = ensureTransport().recognize(job.id, job.bitmap);
    } catch (error) {
      settle(job, asOcrError(error));
      active = null;
      pump();
      return;
    }

    const finish = (): void => {
      job.cleanup();
      if (active === job) active = null;
      pump();
    };
    void call
      .then(
        (result) => {
          if (!job.settled) {
            job.settled = true;
            job.resolve(result);
          }
        },
        (error: unknown) => {
          settle(job, asOcrError(error));
        },
      )
      .finally(finish);
  };

  return {
    recognizePage(bitmap, signal) {
      return new Promise<OcrPageResult>((resolve, reject) => {
        if (disposed) {
          reject(new OcrError('E_OCR_DISPOSED', 'the OCR engine has been disposed'));
          return;
        }
        if (fatal !== null) {
          reject(fatal);
          return;
        }
        if (signal?.aborted === true) {
          reject(new OcrError('E_OCR_ABORTED', 'OCR was aborted before it started'));
          return;
        }

        const parsed = ocrBitmapSchema.safeParse(bitmap);
        if (!parsed.success) {
          reject(
            new OcrError(
              'E_OCR_INVALID',
              `page bitmap is not valid: ${parsed.error.issues[0]?.message ?? 'unknown'}`,
            ),
          );
          return;
        }

        const job: Job = {
          id: nextId,
          bitmap: parsed.data,
          resolve,
          reject,
          signal,
          cleanup: () => undefined,
          settled: false,
        };
        nextId += 1;

        if (signal !== undefined) {
          const onAbort = (): void => {
            if (job.settled) return;
            settle(job, new OcrError('E_OCR_ABORTED', 'OCR was aborted'));
            const index = queue.indexOf(job);
            if (index >= 0) queue.splice(index, 1);
            if (active === job) {
              // The worker finishes the page; its result is discarded by the
              // settled check above, and `finish` starts the next job.
              return;
            }
          };
          signal.addEventListener('abort', onAbort, { once: true });
          job.cleanup = () => signal.removeEventListener('abort', onAbort);
        }

        queue.push(job);
        pump();
      });
    },

    dispose() {
      if (disposed) return;
      disposed = true;
      transport?.dispose();
      transport = null;
      failAll(new OcrError('E_OCR_DISPOSED', 'the OCR engine has been disposed'));
    },
  };
}
