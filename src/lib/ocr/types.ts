/**
 * OCR engine types (M8-01).
 *
 * The engine turns one rendered page bitmap into text plus word, line and block
 * boxes. Boxes are in **bitmap pixels at the raster scale**, with a top-left
 * origin: `x` grows right, `y` grows down. They are not PDF points. Converting
 * to points belongs to the rasterisation/ingest task, which knows the page
 * scale and rotation; doing it here would make the engine depend on a page
 * geometry it never sees.
 *
 * Pure: no imports outside `src/lib`.
 */

/** A rectangle in bitmap pixels, top-left origin. */
export interface OcrBox {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

export interface OcrWord {
  readonly text: string;
  /** Tesseract word confidence, 0..100. */
  readonly confidence: number;
  readonly box: OcrBox;
}

export interface OcrLine {
  readonly text: string;
  readonly confidence: number;
  readonly box: OcrBox;
  readonly words: readonly OcrWord[];
}

export interface OcrBlock {
  readonly text: string;
  readonly confidence: number;
  readonly box: OcrBox;
  /** Paragraph lines flattened in reading order as tesseract reported them. */
  readonly lines: readonly OcrLine[];
}

/**
 * One page's OCR result.
 *
 * `width` and `height` are the bitmap's pixel dimensions, the coordinate space
 * every box uses. `langs` echoes the language codes that produced this result
 * so a stored result can be reproduced. `durationMs` is wall time spent in the
 * engine for this page (recogniser warm-up excluded only if it happened in an
 * earlier call).
 */
export interface OcrPageResult {
  readonly text: string;
  /** Mean page confidence, 0..100; 0 when tesseract reported none. */
  readonly confidence: number;
  readonly width: number;
  readonly height: number;
  readonly langs: readonly string[];
  readonly blocks: readonly OcrBlock[];
  readonly durationMs: number;
}

/**
 * A rendered page bitmap: RGBA, 4 bytes per pixel, row-major, top-left origin.
 * `Uint8ClampedArray` is accepted so a canvas `ImageData.data` can be passed
 * without copying.
 */
export interface OcrBitmap {
  readonly width: number;
  readonly height: number;
  readonly rgba: Uint8Array | Uint8ClampedArray;
}

/** Progress from tesseract, forwarded unchanged. */
export interface OcrProgress {
  readonly status: string;
  readonly progress: number;
}

/** Stable codes for failures the engine can raise. */
export const OCR_ERROR_CODES = [
  'E_OCR_ASSET',
  'E_OCR_WORKER',
  'E_OCR_RECOGNIZE',
  'E_OCR_ABORTED',
  'E_OCR_DISPOSED',
  'E_OCR_INVALID',
] as const;

export type OcrErrorCode = (typeof OCR_ERROR_CODES)[number];

export interface OcrFailure {
  readonly code: OcrErrorCode;
  readonly message: string;
}

/**
 * Worker protocol. `init` has no id because it answers nothing: a failure to
 * load the local assets surfaces on the first `recognize`, whose id carries it.
 * Progress with `id: 0` is engine start-up before any page is assigned.
 */
export interface OcrInitMessage {
  readonly type: 'init';
  readonly langs: readonly string[];
  readonly assetBase: string;
}

export interface OcrRecognizeMessage {
  readonly type: 'recognize';
  readonly id: number;
  readonly bitmap: OcrBitmap;
}

export type OcrWorkerRequest = OcrInitMessage | OcrRecognizeMessage;

export interface OcrProgressMessage {
  readonly type: 'progress';
  readonly id: number;
  readonly status: string;
  readonly progress: number;
}

export interface OcrResultMessage {
  readonly type: 'result';
  readonly id: number;
  readonly result: OcrPageResult;
}

export interface OcrErrorMessage {
  readonly type: 'error';
  readonly id: number;
  readonly error: OcrFailure;
}

export type OcrWorkerResponse = OcrProgressMessage | OcrResultMessage | OcrErrorMessage;
