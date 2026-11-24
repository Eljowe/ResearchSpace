/**
 * The reader's "Recognise text" run model (M8-04).
 *
 * Every transition is table-driven because the interesting behaviour is the
 * ignored event: progress after a cancel, a second concurrent run, a progress
 * callback from a different page total. The selectors pin the copy the reader
 * will show, so the wiring task cannot drift from these strings.
 */

import { describe, expect, it } from 'vitest';
import {
  applyOcrProgress,
  beginOcr,
  canRecognise,
  completedPages,
  hasOcrPages,
  IDLE_OCR_STATE,
  OCR_ACTION_LABEL,
  OCR_AGAIN_LABEL,
  OCR_CANCEL_LABEL,
  OCR_RETRY_LABEL,
  ocrActionLabel,
  ocrAnnouncement,
  ocrCancelled,
  ocrDone,
  ocrFailed,
  ocrNote,
  ocrPageCount,
  ocrPercent,
  ocrReanchorNotice,
  SCANNED_TEXT_HINT,
  shouldShowScannedBanner,
  type OcrProgress,
  type OcrState,
} from '../../../src/features/reader/ocrModel';
import type { ExtractionResult } from '../../../src/services/pdf/schema';

function running(overrides: Partial<Extract<OcrState, { status: 'running' }>> = {}): OcrState {
  return {
    status: 'running',
    page: 1,
    index: 1,
    total: 3,
    phase: 'render',
    startedAt: 1_000,
    ...overrides,
  };
}

function progress(overrides: Partial<OcrProgress> = {}): OcrProgress {
  return { page: 1, index: 1, total: 3, phase: 'render', ...overrides };
}

describe('beginOcr', () => {
  it('starts at the first requested page', () => {
    expect(beginOcr(IDLE_OCR_STATE, { pages: [3, 7, 9], startedAt: 42 })).toEqual({
      status: 'running',
      page: 3,
      index: 1,
      total: 3,
      phase: 'render',
      startedAt: 42,
    });
  });

  it('starts a fresh run from every finished state', () => {
    const finished: OcrState[] = [
      { status: 'done', recognised: 2, total: 2 },
      { status: 'cancelled', completed: 1, total: 2 },
      { status: 'failed', message: 'boom' },
    ];
    for (const state of finished) {
      expect(beginOcr(state, { pages: [1], startedAt: 5 })).toMatchObject({
        status: 'running',
        page: 1,
        total: 1,
      });
    }
  });

  it('ignores a second concurrent run', () => {
    const state = running();
    expect(beginOcr(state, { pages: [2], startedAt: 2_000 })).toBe(state);
  });

  it('ignores an empty page list and a malformed first page', () => {
    expect(beginOcr(IDLE_OCR_STATE, { pages: [], startedAt: 1 })).toBe(IDLE_OCR_STATE);
    expect(beginOcr(IDLE_OCR_STATE, { pages: [0, 2], startedAt: 1 })).toBe(IDLE_OCR_STATE);
  });
});

describe('applyOcrProgress', () => {
  interface Case {
    label: string;
    state: OcrState;
    event: OcrProgress;
    expected: OcrState;
  }

  const cases: Case[] = [
    {
      label: 'moves from render to recognise on the same page',
      state: running(),
      event: progress({ phase: 'recognise' }),
      expected: running({ phase: 'recognise' }),
    },
    {
      label: 'accepts the service spelling of the second phase',
      state: running(),
      event: progress({ phase: 'recognize' }),
      expected: running({ phase: 'recognise' }),
    },
    {
      label: 'advances to the next page',
      state: running({ phase: 'recognise' }),
      event: progress({ page: 7, index: 2, phase: 'render' }),
      expected: running({ page: 7, index: 2, total: 3, phase: 'render' }),
    },
    {
      label: 'ignores a stale page from behind the run',
      state: running({ page: 7, index: 2 }),
      event: progress({ page: 3, index: 1 }),
      expected: running({ page: 7, index: 2 }),
    },
    {
      label: 'ignores a render event after the same page started recognising',
      state: running({ phase: 'recognise' }),
      event: progress({ phase: 'render' }),
      expected: running({ phase: 'recognise' }),
    },
    {
      label: 'ignores progress for a different total',
      state: running(),
      event: progress({ total: 4, index: 2, page: 2 }),
      expected: running(),
    },
    {
      label: 'ignores a page number past the total',
      state: running(),
      event: progress({ index: 4 }),
      expected: running(),
    },
    {
      label: 'ignores malformed numbers',
      state: running(),
      event: progress({ index: 0 }),
      expected: running(),
    },
    {
      label: 'ignores progress after idle',
      state: IDLE_OCR_STATE,
      event: progress(),
      expected: IDLE_OCR_STATE,
    },
    {
      label: 'ignores a late progress after cancel',
      state: { status: 'cancelled', completed: 1, total: 3 },
      event: progress({ index: 2, page: 2 }),
      expected: { status: 'cancelled', completed: 1, total: 3 },
    },
    {
      label: 'ignores a late progress after done',
      state: { status: 'done', recognised: 3, total: 3 },
      event: progress({ index: 2, page: 2 }),
      expected: { status: 'done', recognised: 3, total: 3 },
    },
  ];

  it.each(cases)('$label', ({ state, event, expected }) => {
    expect(applyOcrProgress(state, event)).toEqual(expected);
  });

  it('returns the same running state object when the event is ignored', () => {
    const state = running({ index: 2, phase: 'recognise' });
    expect(applyOcrProgress(state, progress({ index: 1 }))).toBe(state);
  });
});

describe('terminal transitions', () => {
  it('reports pages finished before the current position', () => {
    expect(completedPages(running({ index: 1, phase: 'render' }))).toBe(0);
    expect(completedPages(running({ index: 1, phase: 'recognise' }))).toBe(0);
    expect(completedPages(running({ index: 3, phase: 'render' }))).toBe(2);
    expect(completedPages({ status: 'done', recognised: 4, total: 5 })).toBe(4);
    expect(completedPages({ status: 'cancelled', completed: 2, total: 5 })).toBe(2);
    expect(completedPages({ status: 'failed', message: 'boom' })).toBe(0);
    expect(completedPages(IDLE_OCR_STATE)).toBe(0);
  });

  it('finishes a run with its recognised and total page counts', () => {
    expect(ocrDone(running(), { recognised: 2, total: 12 })).toEqual({
      status: 'done',
      recognised: 2,
      total: 12,
    });
  });

  it('ignores a completion after a cancel or a failure', () => {
    const cancelled: OcrState = { status: 'cancelled', completed: 1, total: 3 };
    const failed: OcrState = { status: 'failed', message: 'boom' };
    expect(ocrDone(cancelled, { recognised: 3, total: 3 })).toBe(cancelled);
    expect(ocrDone(failed, { recognised: 3, total: 3 })).toBe(failed);
  });

  it('ignores a completion with an impossible count', () => {
    const state = running();
    expect(ocrDone(state, { recognised: -1, total: 3 })).toBe(state);
    expect(ocrDone(state, { recognised: 1.5, total: 3 })).toBe(state);
  });

  it('records a cancel with the pages that finished', () => {
    expect(ocrCancelled(running(), { completed: 2 })).toEqual({
      status: 'cancelled',
      completed: 2,
      total: 3,
    });
    expect(ocrCancelled(running(), { completed: 1, total: 5 })).toEqual({
      status: 'cancelled',
      completed: 1,
      total: 5,
    });
  });

  it('ignores a cancel after a completion or with a bad count', () => {
    const done: OcrState = { status: 'done', recognised: 3, total: 3 };
    expect(ocrCancelled(done, { completed: 3 })).toBe(done);
    const state = running();
    expect(ocrCancelled(state, { completed: -1 })).toBe(state);
  });

  it('records a failure with an optional page', () => {
    expect(ocrFailed(running(), { message: 'The engine is unavailable.' })).toEqual({
      status: 'failed',
      message: 'The engine is unavailable.',
    });
    expect(ocrFailed(running(), { message: 'Page image was blank.', page: 4 })).toEqual({
      status: 'failed',
      message: 'Page image was blank.',
      page: 4,
    });
  });

  it('ignores a failure after a cancel and an empty message', () => {
    const cancelled: OcrState = { status: 'cancelled', completed: 1, total: 3 };
    expect(ocrFailed(cancelled, { message: 'late' })).toBe(cancelled);
    const state = running();
    expect(ocrFailed(state, { message: '   ' })).toBe(state);
  });
});

describe('canRecognise', () => {
  interface Case {
    label: string;
    input: Parameters<typeof canRecognise>[0];
    expected: boolean;
  }

  const cases: Case[] = [
    {
      label: 'offers the action for a thin paper with bytes',
      input: { state: IDLE_OCR_STATE, hasBytes: true, thinPages: 3 },
      expected: true,
    },
    {
      label: 'is false while a run is going',
      input: { state: running(), hasBytes: true, thinPages: 3 },
      expected: false,
    },
    {
      label: 'is false with no bytes to render',
      input: { state: IDLE_OCR_STATE, hasBytes: false, thinPages: 3 },
      expected: false,
    },
    {
      label: 'is false with zero thin pages',
      input: { state: IDLE_OCR_STATE, hasBytes: true, thinPages: 0 },
      expected: false,
    },
    {
      label: 'is false after a run left no thin pages',
      input: { state: { status: 'done', recognised: 3, total: 3 }, hasBytes: true, thinPages: 0 },
      expected: false,
    },
  ];

  it.each(cases)('$label', ({ input, expected }) => {
    expect(canRecognise(input)).toBe(expected);
  });
});

describe('copy and progress selectors', () => {
  const labelCases: Array<{ label: string; state: OcrState; expected: string }> = [
    { label: 'idle', state: IDLE_OCR_STATE, expected: OCR_ACTION_LABEL },
    { label: 'running', state: running(), expected: OCR_CANCEL_LABEL },
    {
      label: 'done',
      state: { status: 'done', recognised: 3, total: 3 },
      expected: OCR_AGAIN_LABEL,
    },
    {
      label: 'cancelled',
      state: { status: 'cancelled', completed: 1, total: 3 },
      expected: OCR_ACTION_LABEL,
    },
    { label: 'failed', state: { status: 'failed', message: 'boom' }, expected: OCR_RETRY_LABEL },
  ];

  it.each(labelCases)('labels $label as the right action', ({ state, expected }) => {
    expect(ocrActionLabel(state)).toBe(expected);
  });

  const percentCases: Array<{ label: string; state: OcrState; expected: number }> = [
    { label: 'idle', state: IDLE_OCR_STATE, expected: 0 },
    { label: 'running page 3 of 12', state: running({ index: 3, total: 12 }), expected: 25 },
    { label: 'the only page', state: running({ index: 1, total: 1 }), expected: 100 },
    { label: 'done', state: { status: 'done', recognised: 12, total: 12 }, expected: 100 },
    {
      label: 'cancelled before a page finished',
      state: { status: 'cancelled', completed: 0, total: 5 },
      expected: 0,
    },
    {
      label: 'cancelled half way',
      state: { status: 'cancelled', completed: 2, total: 4 },
      expected: 50,
    },
    { label: 'failed', state: { status: 'failed', message: 'boom' }, expected: 0 },
  ];

  it.each(percentCases)('reports $label as a whole percent', ({ state, expected }) => {
    expect(ocrPercent(state)).toBe(expected);
  });

  const announcementCases: Array<{ label: string; state: OcrState; expected: string }> = [
    { label: 'idle', state: IDLE_OCR_STATE, expected: '' },
    {
      label: 'progress',
      state: running({ page: 3, index: 3, total: 12 }),
      expected: 'Recognising page 3 of 12',
    },
    {
      label: 'one page',
      state: running({ page: 1, index: 1, total: 1 }),
      expected: 'Recognising page 1 of 1',
    },
    {
      label: 'completion',
      state: { status: 'done', recognised: 12, total: 12 },
      expected: 'Text recognised on 12 pages',
    },
    {
      label: 'one recognised page',
      state: { status: 'done', recognised: 1, total: 1 },
      expected: 'Text recognised on 1 page',
    },
    {
      label: 'nothing recognised',
      state: { status: 'done', recognised: 0, total: 5 },
      expected: 'No text was recognised',
    },
    {
      label: 'cancel before any page',
      state: { status: 'cancelled', completed: 0, total: 5 },
      expected: 'Text recognition cancelled',
    },
    {
      label: 'cancel part way',
      state: { status: 'cancelled', completed: 2, total: 5 },
      expected: 'Text recognition cancelled after 2 of 5 pages',
    },
    {
      label: 'failure without a page',
      state: { status: 'failed', message: 'The engine is unavailable.' },
      expected: 'Text recognition failed: The engine is unavailable.',
    },
    {
      label: 'failure on a page',
      state: { status: 'failed', message: 'Page image was blank.', page: 4 },
      expected: 'Text recognition failed on page 4: Page image was blank.',
    },
  ];

  it.each(announcementCases)('announces $label', ({ state, expected }) => {
    expect(ocrAnnouncement(state)).toBe(expected);
  });

  it('replaces the unsupported-OCR sentence with the action', () => {
    expect(SCANNED_TEXT_HINT).toBe(
      'Search, anchors and briefs need a text layer. Recognise text to add one from the page images.',
    );
    expect(SCANNED_TEXT_HINT).not.toMatch(/not supported/i);
  });

  it('writes the provenance note without claiming the pages are images-free', () => {
    expect(ocrNote(4, 12)).toBe(
      'Text recognised from page images on 4 of 12 pages. Digital pages keep their own text layer.',
    );
    expect(ocrNote(1, 1)).toBe(
      'Text recognised from page images on 1 of 1 page. Digital pages keep their own text layer.',
    );
  });

  it('exports the action labels the UI pins', () => {
    expect(OCR_ACTION_LABEL).toBe('Recognise text');
    expect(OCR_CANCEL_LABEL).toBe('Cancel');
    expect(OCR_AGAIN_LABEL).toBe('Recognise again');
    expect(OCR_RETRY_LABEL).toBe('Try again');
  });
});

describe('ocrReanchorNotice', () => {
  const cases: Array<{
    label: string;
    notice: Parameters<typeof ocrReanchorNotice>[0];
    expected: string;
  }> = [
    {
      label: 'moved highlights only',
      notice: { moved: 3, orphaned: 0, failed: 0 },
      expected: 'Moved 3 highlights to the recognised text.',
    },
    {
      label: 'one moved highlight',
      notice: { moved: 1, orphaned: 0, failed: 0 },
      expected: 'Moved 1 highlight to the recognised text.',
    },
    {
      label: 'highlights that no longer match',
      notice: { moved: 2, orphaned: 1, failed: 0 },
      expected: 'Moved 2; 1 no longer match the text and need Locate manually.',
    },
    {
      label: 'a failed write appended',
      notice: { moved: 2, orphaned: 1, failed: 1 },
      expected:
        'Moved 2; 1 no longer match the text and need Locate manually. 1 could not be saved.',
    },
    {
      label: 'failures without orphans',
      notice: { moved: 1, orphaned: 0, failed: 2 },
      expected: 'Moved 1 highlight to the recognised text. 2 could not be saved.',
    },
  ];

  it.each(cases)('reports $label', ({ notice, expected }) => {
    expect(ocrReanchorNotice(notice)).toBe(expected);
  });
});

describe('provenance', () => {
  function pages(
    origins: readonly ('text' | 'ocr' | undefined)[],
  ): Pick<ExtractionResult, 'pages'> {
    let end = 0;
    return {
      pages: origins.map((origin, index) => {
        const start = end;
        end += 20;
        return {
          page: index + 1,
          charStart: start,
          charEnd: end,
          ...(origin === undefined ? {} : { origin }),
        };
      }),
    };
  }

  it('counts OCR-derived pages in a mixed paper', () => {
    const extraction = pages(['text', 'ocr', 'text', 'ocr']);
    expect(ocrPageCount(extraction)).toBe(2);
    expect(hasOcrPages(extraction)).toBe(true);
    expect(shouldShowScannedBanner({ extraction, thinPages: [2, 4] })).toBe(false);
  });

  it('keeps the banner for a thin page that is still digital', () => {
    const extraction = pages(['text', 'ocr', undefined]);
    expect(shouldShowScannedBanner({ extraction, thinPages: [2, 3] })).toBe(true);
  });

  it('reports nothing for an all-digital paper', () => {
    const extraction = pages(['text', undefined, 'text']);
    expect(ocrPageCount(extraction)).toBe(0);
    expect(hasOcrPages(extraction)).toBe(false);
    expect(shouldShowScannedBanner({ extraction, thinPages: [] })).toBe(false);
  });

  it('stops treating a scanned paper as a problem once every thin page is recognised', () => {
    const extraction = pages(['ocr', 'ocr', 'ocr']);
    expect(ocrPageCount(extraction)).toBe(3);
    expect(hasOcrPages(extraction)).toBe(true);
    expect(shouldShowScannedBanner({ extraction, thinPages: [1, 2, 3] })).toBe(false);
  });

  it('keeps the banner when a reported thin page is missing from the ranges', () => {
    const extraction = pages(['ocr']);
    expect(shouldShowScannedBanner({ extraction, thinPages: [1, 2] })).toBe(true);
  });
});
