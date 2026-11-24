import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BRIEF_WIDTH,
  DEFAULT_PANE_STATE,
  DEFAULT_PANE_WIDTHS,
  NOTES_WIDTH,
  PANE_HANDLE_WIDTH,
  PANE_STORAGE_KEY,
  RAIL_WIDTH,
  clampPaneWidth,
  documentMinWidth,
  fitAuxiliaryPanes,
  fitPaneWidths,
  readPaneState,
  readerBudget,
  writePaneState,
  type AuxiliaryPaneFit,
  type ReaderAuxiliaryPanes,
  type ReaderPaneWidths,
} from '../../../src/features/reader/paneLayout';
import { shellModeFor, type ShellMode } from '../../../src/lib/layout/breakpoints';

describe('fitAuxiliaryPanes', () => {
  const both: ReaderAuxiliaryPanes = { brief: true, notes: true };
  const notesOnly: ReaderAuxiliaryPanes = { brief: false, notes: true };
  const briefOnly: ReaderAuxiliaryPanes = { brief: true, notes: false };

  const cases: {
    label: string;
    /** `.reader__body` width, after the app rail: not the viewport. */
    availableWidth: number;
    mode: ShellMode;
    justOpened: 'brief' | 'notes' | null;
    panes?: ReaderAuxiliaryPanes;
    railCollapsed?: boolean;
    expected: ReaderAuxiliaryPanes;
  }[] = [
    {
      label: 'keeps both panes open at 1440x900 (1264 px body) when the notes margin opens',
      availableWidth: 1264,
      mode: 'full',
      justOpened: 'notes',
      expected: both,
    },
    {
      label: 'keeps both after a resize at 1440x900 (1264 px body)',
      availableWidth: 1264,
      mode: 'full',
      justOpened: null,
      expected: both,
    },
    {
      label: 'keeps both on a 1920x1080 body (1744 px)',
      availableWidth: 1744,
      mode: 'full',
      justOpened: null,
      expected: both,
    },
    {
      label: 'keeps only the just-opened notes at 1280x800 (1104 px body)',
      availableWidth: 1104,
      mode: 'full',
      justOpened: 'notes',
      expected: notesOnly,
    },
    {
      label: 'keeps the just-opened brief in the same 1104 px body',
      availableWidth: 1104,
      mode: 'full',
      justOpened: 'brief',
      expected: briefOnly,
    },
    {
      label: 'drops the brief on a resize in a 1104 px body',
      availableWidth: 1104,
      mode: 'full',
      justOpened: null,
      expected: notesOnly,
    },
    {
      label: 'keeps both when the 1280 rail is collapsed and its width pays for the notes',
      availableWidth: 1104,
      mode: 'full',
      justOpened: null,
      railCollapsed: true,
      expected: both,
    },
    {
      label: 'keeps both when the 1440 rail is collapsed',
      availableWidth: 1264,
      mode: 'full',
      justOpened: null,
      railCollapsed: true,
      expected: both,
    },
    {
      // 1164 = rail floor 180 + brief floor 280 + notes floor 260 + docMin 420 + 3 handles.
      label: 'keeps both when the body exactly fits the floors and the 420 px measure',
      availableWidth: 1164,
      mode: 'full',
      justOpened: null,
      expected: both,
    },
    {
      label: 'drops to one pane one pixel under that body',
      availableWidth: 1163,
      mode: 'full',
      justOpened: 'notes',
      expected: notesOnly,
    },
    {
      label: 'keeps only the just-opened notes in a 960 px compact body (896 px)',
      availableWidth: 896,
      mode: 'compact',
      justOpened: 'notes',
      expected: notesOnly,
    },
    {
      label: 'never stacks two floating panes below 900: the just-opened brief at 744 px',
      availableWidth: 744,
      mode: 'narrow',
      justOpened: 'brief',
      expected: briefOnly,
    },
    {
      label: 'never stacks two floating panes below 900: the notes win a resize',
      availableWidth: 744,
      mode: 'narrow',
      justOpened: null,
      expected: notesOnly,
    },
    {
      label: 'leaves a lone brief open',
      availableWidth: 1104,
      mode: 'full',
      justOpened: null,
      panes: briefOnly,
      expected: briefOnly,
    },
    {
      label: 'leaves lone notes open',
      availableWidth: 1104,
      mode: 'full',
      justOpened: 'notes',
      panes: notesOnly,
      expected: notesOnly,
    },
    {
      label: 'leaves both closed alone',
      availableWidth: 1104,
      mode: 'full',
      justOpened: null,
      panes: { brief: false, notes: false },
      expected: { brief: false, notes: false },
    },
    {
      label: 'treats an unknown body width as wide',
      availableWidth: Number.NaN,
      mode: 'full',
      justOpened: null,
      expected: both,
    },
    {
      label: 'treats an infinite body width as wide',
      availableWidth: Number.POSITIVE_INFINITY,
      mode: 'full',
      justOpened: null,
      expected: both,
    },
  ];

  it.each(cases)(
    '$label',
    ({ availableWidth, mode, justOpened, panes = both, railCollapsed = false, expected }) => {
      const fit: AuxiliaryPaneFit = {
        availableWidth,
        widths: DEFAULT_PANE_WIDTHS,
        mode,
        railCollapsed,
      };
      expect(fitAuxiliaryPanes(panes, fit, justOpened)).toEqual(expected);
    },
  );

  it('draws its line where fitPaneWidths draws it', () => {
    // The 1440 body keeps both panes only because the brief gives up 40 px:
    // this is the layout's own arithmetic, not a second rule.
    const budget = readerBudget('full', {
      widths: DEFAULT_PANE_WIDTHS,
      briefOpen: true,
      notesOpen: true,
      railCollapsed: false,
    });
    const fitted = fitPaneWidths(
      budget.inline,
      1264 - budget.handles * PANE_HANDLE_WIDTH,
      documentMinWidth('full'),
    );
    expect(fitted).toEqual({
      rail: DEFAULT_PANE_WIDTHS.rail,
      brief: BRIEF_WIDTH.default - 40,
      notes: NOTES_WIDTH.default,
      doc: 420,
    });
  });
});

describe('documentMinWidth', () => {
  it.each([
    ['tight', 300],
    ['narrow', 320],
    ['compact', 420],
    ['full', 420],
  ] as const)('gives %s a %i px document', (mode, expected) => {
    expect(documentMinWidth(mode)).toBe(expected);
  });
});

describe('clampPaneWidth', () => {
  it.each([
    [0, RAIL_WIDTH.min, RAIL_WIDTH.max, RAIL_WIDTH.min],
    [999, RAIL_WIDTH.min, RAIL_WIDTH.max, RAIL_WIDTH.max],
    [240.4, RAIL_WIDTH.min, RAIL_WIDTH.max, 240],
    [Number.NaN, RAIL_WIDTH.min, RAIL_WIDTH.max, RAIL_WIDTH.min],
    [Number.POSITIVE_INFINITY, RAIL_WIDTH.min, RAIL_WIDTH.max, RAIL_WIDTH.min],
  ])('clamps %s into %s..%s as %s', (value, min, max, expected) => {
    expect(clampPaneWidth(value, min, max)).toBe(expected);
  });
});

describe('fitPaneWidths', () => {
  const stored: ReaderPaneWidths = { rail: 220, brief: 340, notes: 300 };

  it('keeps every stored width when the document already fits', () => {
    // 860 stored pane px plus a 420 px document needs 1280; 1300 leaves 20 spare.
    expect(fitPaneWidths(stored, 1300, 420)).toEqual({ ...stored, doc: 440 });
  });

  it('takes the brief down to the document floor when 1248 px leaves 32 px of excess', () => {
    // 1440 window - 176 nav - 16 handles (two 8 px separators) = 1248 px for
    // panes and document. 860 + 420 = 1280, so the brief yields 32 px and the
    // document sits at 420.
    expect(fitPaneWidths(stored, 1248, 420)).toEqual({
      rail: 220,
      brief: BRIEF_WIDTH.default - 32,
      notes: 300,
      doc: 420,
    });
  });

  it('does not mutate the stored widths', () => {
    const input: ReaderPaneWidths = {
      rail: RAIL_WIDTH.max,
      brief: BRIEF_WIDTH.max,
      notes: NOTES_WIDTH.max,
    };
    const snapshot = { ...input };
    fitPaneWidths(input, 700, 420);
    expect(input).toEqual(snapshot);
  });

  it('shrinks the brief before the rail when a window is cramped', () => {
    // 1100 window - 176 nav - 16 handles = 908 px; stored widths leave 348.
    const fitted = fitPaneWidths({ rail: 220, brief: 340, notes: 0 }, 908, 420);
    expect(fitted.brief).toBe(280);
    expect(fitted.rail).toBe(208);
    expect(fitted.doc).toBe(420);
  });

  it('shrinks the brief to its floor before the notes give way', () => {
    const fitted = fitPaneWidths({ rail: 220, brief: 340, notes: 560 }, 1200, 420);
    // 340 px of excess (1120 stored + 420 document - 1200 available). The brief
    // gives its 60 px first, the notes take the other 280 (above their 260
    // floor), and the rail never moves: the documented order is brief, notes,
    // rail, because the notes margin is the writing surface.
    expect(fitted.brief).toBe(BRIEF_WIDTH.min);
    expect(fitted.notes).toBe(280);
    expect(fitted.rail).toBe(220);
    expect(fitted.doc).toBe(420);
  });

  it('never raises a pane that is already below its minimum', () => {
    // The glyph strip and a closed pane are passed as 48 and 0.
    const fitted = fitPaneWidths({ rail: 48, brief: 0, notes: 0 }, 836, 420);
    expect(fitted).toEqual({ rail: 48, brief: 0, notes: 0, doc: 788 });
  });

  it.each([
    ['640 tight', 592, { rail: 48, brief: 0, notes: 0 }, 300, 544],
    ['900 narrow', 836, { rail: 48, brief: 0, notes: 0 }, 320, 788],
    ['1100 compact with a column brief', 914, { rail: 48, brief: 340, notes: 0 }, 420, 526],
    ['1440 full', 1248, { rail: 220, brief: 340, notes: 0 }, 420, 688],
    ['1920 full with both auxiliary panes', 1720, { rail: 220, brief: 340, notes: 300 }, 420, 860],
  ] as const)(
    'fits the stored widths at %s',
    (_label, availableWidth, widths, docMin, expectedDoc) => {
      const fitted = fitPaneWidths(widths, availableWidth, docMin);
      expect(fitted.doc).toBeGreaterThanOrEqual(docMin);
      expect(fitted.doc).toBe(expectedDoc);
    },
  );

  it('returns a zero document when every pane is at its floor and still cannot fit', () => {
    const fitted = fitPaneWidths({ rail: 180, brief: 280, notes: 260 }, 400, 420);
    expect(fitted).toEqual({ rail: 180, brief: 280, notes: 260, doc: 0 });
  });

  it('leaves the widths alone for an unknown available width', () => {
    expect(fitPaneWidths(stored, Number.NaN, 420)).toEqual({ ...stored, doc: 420 });
    expect(fitPaneWidths(stored, 0, 420)).toEqual({ ...stored, doc: 420 });
  });
});

describe('readerBudget', () => {
  const state = (
    panes: Partial<{ briefOpen: boolean; notesOpen: boolean; railCollapsed: boolean }> = {},
  ) => ({
    widths: DEFAULT_PANE_WIDTHS,
    briefOpen: false,
    notesOpen: false,
    railCollapsed: false,
    ...panes,
  });

  it.each([
    [
      '640 tight floats the open brief over the document',
      640,
      { briefOpen: true },
      { rail: 48, brief: 0, notes: 0 },
      { brief: DEFAULT_PANE_WIDTHS.brief, notes: 0 },
      0,
    ],
    [
      '800 narrow floats the open notes over the document',
      800,
      { notesOpen: true },
      { rail: 48, brief: 0, notes: 0 },
      { brief: 0, notes: DEFAULT_PANE_WIDTHS.notes },
      0,
    ],
    [
      '900 compact keeps the brief inline',
      900,
      { briefOpen: true },
      { rail: 48, brief: DEFAULT_PANE_WIDTHS.brief, notes: 0 },
      { brief: 0, notes: 0 },
      1,
    ],
    [
      '960 compact keeps the notes inline',
      960,
      { notesOpen: true },
      { rail: 48, brief: 0, notes: DEFAULT_PANE_WIDTHS.notes },
      { brief: 0, notes: 0 },
      1,
    ],
    [
      '1440 full counts the labelled rail and the open brief',
      1440,
      { briefOpen: true },
      { rail: DEFAULT_PANE_WIDTHS.rail, brief: DEFAULT_PANE_WIDTHS.brief, notes: 0 },
      { brief: 0, notes: 0 },
      2,
    ],
  ] as const)('%s', (label, width, panes, inline, overlay, handles) => {
    const budget = readerBudget(shellModeFor(width), state(panes));
    // The label is part of the table for the failure message.
    expect(budget, label).toEqual({ inline, overlay, handles });
  });

  it('reserves neither the rail nor its handle when the rail is collapsed', () => {
    expect(
      readerBudget('full', state({ railCollapsed: true, briefOpen: true, notesOpen: true })),
    ).toEqual({
      inline: { rail: 0, brief: DEFAULT_PANE_WIDTHS.brief, notes: DEFAULT_PANE_WIDTHS.notes },
      overlay: { brief: 0, notes: 0 },
      // Brief and notes are inline in full; only their two handles remain.
      handles: 2,
    });
  });

  it('keeps each overlay pane at its stored width, clamped to the pane range', () => {
    const budget = readerBudget('tight', {
      widths: { rail: 220, brief: 999, notes: 0 },
      briefOpen: true,
      notesOpen: true,
      railCollapsed: false,
    });
    expect(budget.overlay).toEqual({ brief: BRIEF_WIDTH.max, notes: NOTES_WIDTH.min });
    expect(budget.inline).toEqual({ rail: 48, brief: 0, notes: 0 });
    expect(budget.handles).toBe(0);
  });

  it('counts no handle for a closed inline pane', () => {
    expect(readerBudget('compact', state()).handles).toBe(0);
    expect(readerBudget('compact', state({ briefOpen: true })).handles).toBe(1);
  });
});

function fakeStorage(initial: Record<string, string>): Storage {
  const store = new Map(Object.entries(initial));
  return {
    get length() {
      return store.size;
    },
    clear: () => store.clear(),
    getItem: (key: string) => store.get(key) ?? null,
    key: (index: number) => [...store.keys()][index] ?? null,
    removeItem: (key: string) => {
      store.delete(key);
    },
    setItem: (key: string, value: string) => {
      store.set(key, value);
    },
  };
}

function withStorage(entries: Record<string, string>): Storage {
  const storage = fakeStorage(entries);
  vi.stubGlobal('window', { localStorage: storage });
  return storage;
}

describe('pane state storage', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('falls back to the defaults with no stored payload', () => {
    withStorage({});
    expect(readPaneState()).toEqual(DEFAULT_PANE_STATE);
  });

  it('reads the legacy { rail, brief } payload and fills the notes default', () => {
    withStorage({ [PANE_STORAGE_KEY]: JSON.stringify({ rail: 260, brief: 300 }) });
    expect(readPaneState()).toEqual({
      rail: 260,
      brief: 300,
      notes: NOTES_WIDTH.default,
      railCollapsed: false,
    });
  });

  it('clamps out-of-range stored widths instead of dropping the payload', () => {
    withStorage({
      [PANE_STORAGE_KEY]: JSON.stringify({ rail: 999, brief: 100, notes: 900 }),
    });
    expect(readPaneState()).toEqual({
      rail: RAIL_WIDTH.max,
      brief: BRIEF_WIDTH.min,
      notes: NOTES_WIDTH.max,
      railCollapsed: false,
    });
  });

  it('keeps the remembered rail collapse', () => {
    withStorage({
      [PANE_STORAGE_KEY]: JSON.stringify({ ...DEFAULT_PANE_STATE, railCollapsed: true }),
    });
    expect(readPaneState().railCollapsed).toBe(true);
  });

  it('falls back to the defaults for malformed JSON or a wrong field type', () => {
    withStorage({ [PANE_STORAGE_KEY]: '{not json' });
    expect(readPaneState()).toEqual(DEFAULT_PANE_STATE);

    withStorage({ [PANE_STORAGE_KEY]: JSON.stringify({ rail: 'wide', brief: 300 }) });
    expect(readPaneState()).toEqual(DEFAULT_PANE_STATE);
  });

  it('writes and reads back the whole state under the existing key', () => {
    const storage = withStorage({});
    const state = {
      rail: 300,
      brief: 400,
      notes: 420,
      railCollapsed: true,
    };
    writePaneState(state);
    expect(JSON.parse(storage.getItem(PANE_STORAGE_KEY) ?? 'null')).toEqual(state);
    expect(readPaneState()).toEqual(state);
  });

  it('does not throw when storage itself throws', () => {
    vi.stubGlobal('window', {
      localStorage: {
        getItem: () => {
          throw new Error('denied');
        },
        setItem: () => {
          throw new Error('denied');
        },
      },
    });
    expect(readPaneState()).toEqual(DEFAULT_PANE_STATE);
    expect(() => writePaneState(DEFAULT_PANE_STATE)).not.toThrow();
  });
});
