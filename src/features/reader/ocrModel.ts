/**
 * Pure run state, copy and provenance rules behind the reader's
 * "Recognise text" action (TASKS M8-04).
 *
 * The run is modelled as a discriminated union rather than a set of flags, so
 * "running", "finished" and "cancelled" cannot hold at once. Every transition
 * returns the next state and ignores events the caller could not have meant
 * (progress after a cancel, a second run while one is going, a progress
 * callback for a different page total) instead of throwing: progress arrives
 * from an async pipeline and the reader must stay mounted.
 *
 * Provenance lives here too because the scanned banner is a copy decision, not
 * a density one: once every thin page has been recognised from its image the
 * paper is an ordinary paper with an OCR note, so `E_PDF_NO_TEXT` must stop
 * being reported as a problem.
 *
 * No React and no Tauri: the wiring task imports this from the reader shell.
 */

import type { ExtractionResult } from '../../services/pdf/schema';

/** Which side of the pipeline a page is on; the second phase is British here. */
export type OcrPhase = 'render' | 'recognise';

/**
 * The progress event `recognisePages` emits. The service spells the second
 * phase `recognize`, so the model accepts both and normalises the state value.
 */
export interface OcrProgress {
  /** 1-based PDF page number. */
  page: number;
  /** 1-based position in the requested page list. */
  index: number;
  total: number;
  phase: 'render' | 'recognise' | 'recognize';
}

export type OcrState =
  | { status: 'idle' }
  | {
      status: 'running';
      /** 1-based PDF page number being worked on. */
      page: number;
      /** 1-based position of that page in the run's page list. */
      index: number;
      total: number;
      phase: OcrPhase;
      /** `Date.now()` at the run's start; the UI derives elapsed time from it. */
      startedAt: number;
    }
  | {
      status: 'done';
      /** Pages whose text is now OCR-derived. */ recognised: number;
      total: number;
    }
  | {
      status: 'cancelled';
      /** Pages finished before the cancel took effect. */ completed: number;
      total: number;
    }
  | {
      status: 'failed';
      /** User-facing sentence; no error codes. */ message: string;
      page?: number;
    };

/** The run before any recognition. */
export const IDLE_OCR_STATE: OcrState = { status: 'idle' };

/* ------------------------------------------------------------------ copy */

/** The action that starts recognition. */
export const OCR_ACTION_LABEL = 'Recognise text';
/** The action while the run is going. */
export const OCR_CANCEL_LABEL = 'Cancel';
/** The action once a document has been recognised. */
export const OCR_AGAIN_LABEL = 'Recognise again';
/** The action after a failure. */
export const OCR_RETRY_LABEL = 'Try again';

/**
 * Replacement for the old "OCR is not supported yet" sentence inside the
 * low-text banner. It names the action instead of claiming the feature is
 * missing.
 */
export const SCANNED_TEXT_HINT =
  'Search, anchors and briefs need a text layer. Recognise text to add one from the page images.';

/**
 * The provenance note shown after a run. It says where the text came from; it
 * does not claim the pages carry no images, because they plainly do.
 */
export function ocrNote(recognised: number, total: number): string {
  const pageWord = total === 1 ? 'page' : 'pages';
  return `Text recognised from page images on ${recognised} of ${total} ${pageWord}. Digital pages keep their own text layer.`;
}

/** The re-anchor counts a merge reports next to the OCR result. */
export interface OcrReanchorNotice {
  /** Highlights whose stored geometry followed the recognised text. */
  moved: number;
  /** Highlights the new text cannot re-find; the rail flags them. */
  orphaned: number;
  /** Writes that were rejected; those rows kept their old geometry. */
  failed: number;
}

/**
 * One sentence for `role="status"` after a merge. It counts rows only: a moved
 * highlight is done, an orphan needs the user, and a failure kept its old spot.
 */
export function ocrReanchorNotice(notice: OcrReanchorNotice): string {
  let sentence: string;
  if (notice.orphaned > 0) {
    sentence = `Moved ${notice.moved}; ${notice.orphaned} no longer match the text and need Locate manually.`;
  } else {
    const highlight = notice.moved === 1 ? 'highlight' : 'highlights';
    sentence = `Moved ${notice.moved} ${highlight} to the recognised text.`;
  }
  if (notice.failed > 0) {
    sentence += ` ${notice.failed} could not be saved.`;
  }
  return sentence;
}

/* ------------------------------------------------------------- transitions */

function isPositiveInt(value: number): boolean {
  return Number.isInteger(value) && value > 0;
}

function isNonNegativeInt(value: number): boolean {
  return Number.isInteger(value) && value >= 0;
}

/**
 * Start a run over `pages` (the thin pages, in processing order). A second
 * call while running is ignored, and so is a run with nothing to do.
 */
export function beginOcr(
  current: OcrState,
  input: { readonly pages: readonly number[]; readonly startedAt: number },
): OcrState {
  if (current.status === 'running') return current;
  const first = input.pages[0];
  if (first === undefined || !isPositiveInt(first)) return current;
  return {
    status: 'running',
    page: first,
    index: 1,
    total: input.pages.length,
    phase: 'render',
    startedAt: input.startedAt,
  };
}

/**
 * Apply one progress event. Ignored unless the run is going, the total matches
 * the run, the numbers are sane, and the event is not a stale page or a phase
 * regression on the current page.
 */
export function applyOcrProgress(current: OcrState, progress: OcrProgress): OcrState {
  if (current.status !== 'running') return current;
  if (!isPositiveInt(progress.page)) return current;
  if (!isPositiveInt(progress.index) || !isPositiveInt(progress.total)) return current;
  if (progress.total !== current.total) return current;
  if (progress.index > progress.total) return current;
  if (progress.index < current.index) return current;

  const phase: OcrPhase = progress.phase === 'render' ? 'render' : 'recognise';
  if (progress.index === current.index && current.phase === 'recognise' && phase === 'render') {
    return current;
  }

  return {
    ...current,
    page: progress.page,
    index: progress.index,
    phase,
  };
}

/** Finish a run. A late completion after a cancel or failure is ignored. */
export function ocrDone(
  current: OcrState,
  input: { readonly recognised: number; readonly total: number },
): OcrState {
  if (current.status !== 'running') return current;
  if (!isNonNegativeInt(input.recognised) || !isNonNegativeInt(input.total)) return current;
  return { status: 'done', recognised: input.recognised, total: input.total };
}

/**
 * Pages finished before the state's current position. A cancel report needs
 * this: the run stops between pages, so the page in progress does not count.
 */
export function completedPages(state: OcrState): number {
  switch (state.status) {
    case 'running':
      return Math.max(0, state.index - 1);
    case 'done':
      return state.recognised;
    case 'cancelled':
      return state.completed;
    case 'idle':
    case 'failed':
      return 0;
  }
}

/** Mark a run cancelled, keeping how many pages had finished. */
export function ocrCancelled(
  current: OcrState,
  input: { readonly completed: number; readonly total?: number },
): OcrState {
  if (current.status !== 'running') return current;
  if (!isNonNegativeInt(input.completed)) return current;
  const total = input.total ?? current.total;
  if (!isNonNegativeInt(total)) return current;
  return { status: 'cancelled', completed: input.completed, total };
}

/** Mark a run failed with a sentence already fit for the user. */
export function ocrFailed(
  current: OcrState,
  input: { readonly message: string; readonly page?: number },
): OcrState {
  if (current.status !== 'running') return current;
  if (input.message.trim().length === 0) return current;
  return input.page === undefined
    ? { status: 'failed', message: input.message }
    : { status: 'failed', message: input.message, page: input.page };
}

/* ------------------------------------------------------------- selectors */

export interface CanRecogniseInput {
  readonly state: OcrState;
  /** True when the reader holds the PDF's bytes to render from. */
  readonly hasBytes: boolean;
  /** Number of pages under the density threshold; zero means nothing to do. */
  readonly thinPages: number;
}

/**
 * The action is offered only when there is a file, at least one thin page, and
 * no run already going. A finished run leaves no thin pages, so it never
 * offers itself again.
 */
export function canRecognise(input: CanRecogniseInput): boolean {
  if (input.state.status === 'running') return false;
  if (!input.hasBytes) return false;
  return input.thinPages > 0;
}

/** The button's label for the state; `Cancel` while a run is going. */
export function ocrActionLabel(state: OcrState): string {
  switch (state.status) {
    case 'idle':
      return OCR_ACTION_LABEL;
    case 'running':
      return OCR_CANCEL_LABEL;
    case 'done':
      return OCR_AGAIN_LABEL;
    case 'cancelled':
      return OCR_ACTION_LABEL;
    case 'failed':
      return OCR_RETRY_LABEL;
  }
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, Math.round(value)));
}

/** Whole percent for the progress bar; `idle` and `failed` report 0. */
export function ocrPercent(state: OcrState): number {
  switch (state.status) {
    case 'idle':
    case 'failed':
      return 0;
    case 'running':
      return state.total > 0 ? clampPercent((state.index / state.total) * 100) : 0;
    case 'done':
      return 100;
    case 'cancelled':
      return state.total > 0 ? clampPercent((state.completed / state.total) * 100) : 0;
  }
}

function pageCountLabel(count: number): string {
  return `${count} ${count === 1 ? 'page' : 'pages'}`;
}

/**
 * One sentence for `role="status"`. Empty while idle, because there is nothing
 * to announce before the user acts.
 */
export function ocrAnnouncement(state: OcrState): string {
  switch (state.status) {
    case 'idle':
      return '';
    case 'running':
      return `Recognising page ${state.page} of ${state.total}`;
    case 'done':
      return state.recognised === 0
        ? 'No text was recognised'
        : `Text recognised on ${pageCountLabel(state.recognised)}`;
    case 'cancelled':
      return state.completed === 0
        ? 'Text recognition cancelled'
        : `Text recognition cancelled after ${state.completed} of ${state.total} pages`;
    case 'failed':
      return state.page === undefined
        ? `Text recognition failed: ${state.message}`
        : `Text recognition failed on page ${state.page}: ${state.message}`;
  }
}

/* ------------------------------------------------------------ provenance */

/** The page ranges the provenance selectors read. */
type PageRanges = Pick<ExtractionResult, 'pages'>;

/** How many pages carry text recognised from an image. */
export function ocrPageCount(extraction: PageRanges): number {
  let count = 0;
  for (const range of extraction.pages) {
    if (range.origin === 'ocr') count += 1;
  }
  return count;
}

/** True when at least one page's text came from the OCR pipeline. */
export function hasOcrPages(extraction: PageRanges): boolean {
  return ocrPageCount(extraction) > 0;
}

export interface ScannedBannerInput {
  readonly extraction: PageRanges;
  /**
   * The pages `pickThinPages` reported before recognition. This is the only
   * record of which pages were the problem, so it must be kept across the run.
   */
  readonly thinPages: readonly number[];
}

/**
 * The low-text banner is a report about pages that still have no text. Once
 * every thin page has been recognised, it stops being a problem and turns into
 * the provenance note (`ocrNote`); a thin page left digital keeps it.
 */
export function shouldShowScannedBanner(input: ScannedBannerInput): boolean {
  if (input.thinPages.length === 0) return false;
  const byPage = new Map(input.extraction.pages.map((range) => [range.page, range] as const));
  return input.thinPages.some((page) => byPage.get(page)?.origin !== 'ocr');
}
