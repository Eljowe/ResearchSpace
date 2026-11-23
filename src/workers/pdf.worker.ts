/**
 * Web-worker entry for PDF extraction.
 *
 * Thin transport around `extractPaper`: the worker owns the pdf.js module and
 * its own worker script, the core stays environment-free. The UI will post
 * `ExtractRequest` and receive exactly one `ExtractResponse` per request; the
 * `id` echoes back so several extractions can be in flight.
 *
 * This file is not imported by any route yet (M0-06 provides the transport; the
 * ingest job and reader connect it later).
 */

import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import pdfJsWorkerUrl from 'pdfjs-dist/legacy/build/pdf.worker.mjs?url';
import { z } from 'zod';
import { extractPaper, PdfExtractionError } from '../services/pdf/extract';
import type { ExtractionResult } from '../services/pdf/schema';

// pdf.js defaults to a fake worker in Node but needs its real worker script in
// a browser; Vite emits the matching legacy worker as an asset.
pdfjs.GlobalWorkerOptions.workerSrc = pdfJsWorkerUrl;

export interface ExtractRequest {
  readonly type: 'extract';
  readonly id: number;
  readonly bytes: Uint8Array;
}

export type ExtractResponse =
  | { readonly type: 'extracted'; readonly id: number; readonly result: ExtractionResult }
  | {
      readonly type: 'failed';
      readonly id: number;
      readonly error: { readonly code: string; readonly message: string };
    };

const requestSchema = z.object({
  type: z.literal('extract'),
  id: z.number().int(),
  bytes: z.instanceof(Uint8Array),
});

/** The worker global, typed by hand because `lib.dom` types `self` as a window. */
interface WorkerScope {
  onmessage: ((event: MessageEvent<unknown>) => void) | null;
  postMessage(message: ExtractResponse): void;
}

/**
 * The members this worker drives. Checked once at module load rather than per
 * message: a global without `postMessage` cannot answer any request, so failing
 * here is the only way a missing scope becomes visible.
 */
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
    throw new Error('pdf.worker.ts must load in a worker: globalThis has no postMessage');
  }
  return candidate;
}

const scope = requireWorkerScope();

function failed(id: number, code: string, message: string): ExtractResponse {
  return { type: 'failed', id, error: { code, message } };
}

async function handleMessage(data: unknown): Promise<void> {
  const parsed = requestSchema.safeParse(data);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    scope.postMessage(
      failed(0, 'E_PDF_BAD_REQUEST', issue?.message ?? 'malformed extraction request'),
    );
    return;
  }

  const { id, bytes } = parsed.data;
  try {
    const result = await extractPaper(bytes, { pdfjs });
    scope.postMessage({ type: 'extracted', id, result });
  } catch (error) {
    const code = error instanceof PdfExtractionError ? error.code : 'E_PDF_UNKNOWN';
    const message = error instanceof Error ? error.message : String(error);
    scope.postMessage(failed(id, code, message));
  }
}

scope.onmessage = (event: MessageEvent<unknown>) => {
  void handleMessage(event.data);
};
