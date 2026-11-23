/**
 * Web-worker entry for OCR (M8-01).
 *
 * Thin transport around `createOcrRecognizer`: the worker owns tesseract.js and
 * its nested worker, the engine owns the queue and never sees tesseract. The
 * message protocol is the discriminated union in `lib/ocr/types`:
 * `init` configures language codes and the local asset directory, `recognize`
 * carries one page bitmap, and `progress`/`result`/`error` answer it.
 *
 * `init` is answered only by the first `recognize`: the engine posts both
 * immediately, and a start-up failure (missing core or traineddata) surfaces as
 * that request's `error` with `E_OCR_ASSET`.
 *
 * Messages are chained rather than handled concurrently; tesseract has one API
 * instance per worker and concurrent jobs would cross their output.
 */

import type { OcrProgress, OcrWorkerResponse } from '../lib/ocr/types';
import { OcrError } from '../services/ocr/errors';
import { ocrWorkerRequestSchema } from '../services/ocr/protocol';
import { createOcrRecognizer, type OcrRecognizer } from '../services/ocr/recognize';

/** The worker global, typed by hand because `lib.dom` types `self` as a window. */
interface WorkerScope {
  onmessage: ((event: MessageEvent<unknown>) => void) | null;
  postMessage(message: OcrWorkerResponse): void;
}

function isWorkerScope(value: unknown): value is WorkerScope {
  if (typeof value !== 'object' || value === null) return false;
  const scope = value as { postMessage?: unknown; onmessage?: unknown };
  return (
    typeof scope.postMessage === 'function' &&
    (scope.onmessage === null ||
      scope.onmessage === undefined ||
      typeof scope.onmessage === 'function')
  );
}

function requireWorkerScope(): WorkerScope {
  const candidate: unknown = globalThis;
  if (!isWorkerScope(candidate)) {
    throw new Error('ocr.worker.ts must load in a worker: globalThis has no postMessage');
  }
  return candidate;
}

const scope = requireWorkerScope();

interface WorkerConfig {
  readonly langs: readonly string[];
  readonly assetBase: string;
}

let config: WorkerConfig | null = null;
let recognizer: Promise<OcrRecognizer> | null = null;
/** The page whose progress tesseract is reporting; 0 during start-up. */
let activeId = 0;

function reportProgress(progress: OcrProgress): void {
  scope.postMessage({
    type: 'progress',
    id: activeId,
    status: progress.status,
    progress: progress.progress,
  });
}

function recognizerFor(current: WorkerConfig): Promise<OcrRecognizer> {
  recognizer ??= createOcrRecognizer({
    langs: current.langs,
    assetBase: current.assetBase,
    logger: reportProgress,
  });
  return recognizer;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function fail(id: number, error: unknown): void {
  const ocr =
    error instanceof OcrError
      ? error
      : new OcrError('E_OCR_RECOGNIZE', `OCR failed: ${messageOf(error)}`, { cause: error });
  scope.postMessage({ type: 'error', id, error: { code: ocr.code, message: ocr.message } });
}

async function handleMessage(data: unknown): Promise<void> {
  const parsed = ocrWorkerRequestSchema.safeParse(data);
  if (!parsed.success) {
    fail(
      0,
      new OcrError(
        'E_OCR_INVALID',
        `OCR worker request is not valid: ${parsed.error.issues[0]?.message ?? 'unknown'}`,
      ),
    );
    return;
  }

  const message = parsed.data;
  if (message.type === 'init') {
    config = { langs: message.langs, assetBase: message.assetBase };
    return;
  }

  activeId = message.id;
  const current = config;
  if (current === null) {
    fail(message.id, new OcrError('E_OCR_WORKER', 'init must arrive before recognize'));
    return;
  }

  try {
    const engine = await recognizerFor(current);
    const result = await engine.recognize(message.bitmap);
    scope.postMessage({ type: 'result', id: message.id, result });
  } catch (error) {
    fail(message.id, error);
  } finally {
    activeId = 0;
  }
}

let chain: Promise<void> = Promise.resolve();

scope.onmessage = (event: MessageEvent<unknown>) => {
  chain = chain.then(
    () => handleMessage(event.data),
    () => handleMessage(event.data),
  );
};
