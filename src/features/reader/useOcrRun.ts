/**
 * The reader's "Recognise text" run (TASKS M8-04).
 *
 * Keeps `ReaderPage` to a few lines: one engine, one abort controller, and the
 * run's state/copy decisions all live in `ocrModel` (tested there). This hook
 * only drives the pipeline and owns the lifetime of the two resources:
 *
 *  - the OCR engine is created on the first run and disposed on unmount;
 *  - the AbortController is cancelled by `cancel`, by a second document, and by
 *    unmount, and `extractWithOcr` checks it between pages.
 *
 * A stored paper's merged extraction is written back to the extraction cache so
 * the next open never re-recognises its pages. A locally picked file has no
 * `sourceId`, so its result lives for this session only (no cache write).
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { createOcrEngine, type OcrEngine } from '../../services/ocr/engine';
import { extractWithOcr, pickThinPages } from '../../services/ocr/extractOcr';
import { MIN_CHARS_PER_PAGE } from '../../services/pdf/diagnostics';
import type { PdfJsHandle } from '../../services/pdf/extract';
import {
  CACHE_WRITE_WARNING,
  cachePayloadOf,
  writeExtractionCache,
} from '../../services/pdf/extractionCache';
import { loadPdfJsHandle } from '../../services/pdf/render';
import type { ExtractionResult } from '../../services/pdf/schema';
import {
  applyOcrProgress,
  beginOcr,
  completedPages,
  IDLE_OCR_STATE,
  ocrCancelled,
  ocrDone,
  ocrFailed,
  ocrPageCount,
  type OcrState,
} from './ocrModel';

export interface OcrRunInput {
  /** The PDF's bytes, kept by the reader so no file is read again. */
  readonly bytes: Uint8Array | null;
  /** The stored source id; null for a locally picked file, which cannot cache. */
  readonly sourceId: string | null;
  /** The extraction the pages are recognised from; null before a load. */
  readonly extraction: ExtractionResult | null;
  /** The loaded pdf.js handle, when the reader already has one. */
  readonly pdfjs?: PdfJsHandle;
}

export interface OcrRunHandlers {
  /** The merged extraction, ready to replace the document's text. */
  onMerged(extraction: ExtractionResult): void;
}

export interface OcrRun {
  state: OcrState;
  start(): void;
  cancel(): void;
  /** A cache write that failed; the recognition itself still succeeded. */
  warning: string | null;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function useOcrRun(input: OcrRunInput, handlers: OcrRunHandlers): OcrRun {
  const inputRef = useRef(input);
  inputRef.current = input;
  const handlersRef = useRef(handlers);
  handlersRef.current = handlers;

  const [state, setState] = useState<OcrState>(IDLE_OCR_STATE);
  const [warning, setWarning] = useState<string | null>(null);
  const stateRef = useRef<OcrState>(IDLE_OCR_STATE);
  const engineRef = useRef<OcrEngine | null>(null);
  const controllerRef = useRef<AbortController | null>(null);
  const aliveRef = useRef(true);

  const transition = useCallback((update: (current: OcrState) => OcrState): void => {
    if (!aliveRef.current) return;
    const next = update(stateRef.current);
    if (next === stateRef.current) return;
    stateRef.current = next;
    setState(next);
  }, []);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      controllerRef.current?.abort();
      controllerRef.current = null;
      engineRef.current?.dispose();
      engineRef.current = null;
    };
  }, []);

  /**
   * A different document must not receive the previous run's text. The effect
   * aborts a run still going and clears the finished note; the same bytes and
   * source across an `onMerged` re-render are not a new document.
   */
  const identityRef = useRef({ bytes: input.bytes, sourceId: input.sourceId });
  useEffect(() => {
    const previous = identityRef.current;
    if (previous.bytes === input.bytes && previous.sourceId === input.sourceId) return;
    identityRef.current = { bytes: input.bytes, sourceId: input.sourceId };
    controllerRef.current?.abort();
    controllerRef.current = null;
    stateRef.current = IDLE_OCR_STATE;
    setState(IDLE_OCR_STATE);
    setWarning(null);
  }, [input.bytes, input.sourceId]);

  const run = useCallback(async (): Promise<void> => {
    // A second start while a run is going is ignored, not queued.
    if (controllerRef.current !== null) return;
    const { bytes, extraction, pdfjs, sourceId } = inputRef.current;
    if (bytes === null || extraction === null) return;

    const pages = pickThinPages(extraction, MIN_CHARS_PER_PAGE);
    if (pages.length === 0) return;

    const started = beginOcr(stateRef.current, { pages, startedAt: Date.now() });
    if (started.status !== 'running') return;
    transition(() => started);
    setWarning(null);

    const controller = new AbortController();
    controllerRef.current = controller;

    try {
      const handle = pdfjs ?? (await loadPdfJsHandle());
      if (controller.signal.aborted) return;

      engineRef.current ??= createOcrEngine();
      const engine = engineRef.current;

      const merged = await extractWithOcr({
        sourceId: sourceId ?? '',
        bytes,
        pdfjs: handle,
        engine,
        base: extraction,
        threshold: MIN_CHARS_PER_PAGE,
        onProgress: (progress) => transition((current) => applyOcrProgress(current, progress)),
        signal: controller.signal,
      });
      if (controller.signal.aborted || !aliveRef.current) return;

      transition((current) =>
        ocrDone(current, { recognised: ocrPageCount(merged), total: pages.length }),
      );
      handlersRef.current.onMerged(merged);

      // A local file has no library row to key the cache on, so its recognised
      // text is kept for this session only.
      if (sourceId !== null) {
        try {
          await writeExtractionCache(sourceId, merged.extractorVersion, cachePayloadOf(merged));
        } catch {
          if (aliveRef.current) setWarning(CACHE_WRITE_WARNING);
        }
      }
    } catch (error) {
      // Cancelling (or replacing the document) is not a failure to report.
      if (controller.signal.aborted || !aliveRef.current) return;
      transition((current) => ocrFailed(current, { message: messageOf(error) }));
    } finally {
      if (controllerRef.current === controller) controllerRef.current = null;
    }
  }, [transition]);

  const start = useCallback((): void => {
    void run();
  }, [run]);

  const cancel = useCallback((): void => {
    const controller = controllerRef.current;
    if (controller === null) return;
    transition((current) => ocrCancelled(current, { completed: completedPages(current) }));
    controller.abort();
  }, [transition]);

  return { state, start, cancel, warning };
}
