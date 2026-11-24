/**
 * Reader pane widths, their fitted sizes and their persistence (M2-02).
 *
 * Browser mode stores the pane state in `localStorage`. Tauri mode should swap
 * `readPaneState`/`writePaneState` for the `store` IPC service
 * (`src/services/store.ts`, key `settings.readerPanes`) once settings exist;
 * the component only depends on this seam.
 *
 * Two widths exist for every pane: the stored one the user chose, and the
 * effective one a narrow window can afford. `fitPaneWidths` returns the
 * effective set without touching the stored values, so a window that is too
 * narrow for the chosen widths shrinks the panes for the layout only and the
 * stored choice survives the window growing back.
 */

import { z } from 'zod';
import type { ShellMode } from '../../lib/layout/breakpoints';

export const PANE_STORAGE_KEY = 'researchSpace.reader.panes.v1';

/** The stored widths of the three panes beside the document. */
export interface ReaderPaneWidths {
  rail: number;
  brief: number;
  notes: number;
}

/** What persists: the widths plus the remembered rail collapse. */
export interface ReaderPaneState extends ReaderPaneWidths {
  railCollapsed: boolean;
}

/** Width the rail takes as a glyph strip, below the shell's `full` mode. */
export const RAIL_GLYPH_WIDTH = 48;

/** Width of the separator between two panes; CSS `.resize-handle`. */
export const PANE_HANDLE_WIDTH = 8;

/**
 * Ranges the rail is raised so the inline annotation inspector (filters, row
 * titles, editor) still has room at the narrow end; the glyph strip below
 * 1100 px is a separate fixed width, not this range.
 */
export const RAIL_WIDTH = { min: 180, max: 420, default: 220 } as const;
/**
 * The brief may grow to 720 px so a results or methods claim reads on one or two
 * lines instead of a column of fragments. It is fitted down toward `min` before
 * the document gives up its measure.
 */
export const BRIEF_WIDTH = { min: 280, max: 720, default: 340 } as const;
export const NOTES_WIDTH = { min: 260, max: 560, default: 300 } as const;

/** The two panes beside the document; the rail is always present. */
export type AuxiliaryPane = 'brief' | 'notes';

export interface ReaderAuxiliaryPanes {
  brief: boolean;
  notes: boolean;
}

/** The room the decision is made in: `.reader__body` and the widths it spends. */
export interface AuxiliaryPaneFit {
  /** `.reader__body` width: the window minus the app rail, handles included. */
  availableWidth: number;
  /** The stored pane widths, as `readerBudget` takes them. */
  widths: ReaderPaneWidths;
  mode: ShellMode;
  railCollapsed: boolean;
}

/**
 * The auxiliary panes to keep open in the room the body has.
 *
 * Both may stay open when the rail, both panes and the document's floor still
 * fit the body once `fitPaneWidths` has shrunk the panes toward their
 * minimums. The arithmetic is the layout's own (`readerBudget` then
 * `fitPaneWidths`, handles included), so this decision cannot disagree with the
 * columns it governs. When they do not fit, only the pane the user just opened
 * stays open (`justOpened`); with nothing opened just now it is the notes
 * margin, because the document and its notes are the reading surface and the
 * brief is secondary.
 *
 * Below the overlay breakpoint each pane floats over the document instead of
 * taking a column, so two would stack; there the same single-pane rule applies
 * regardless of width. The persisted widths, the toggles and the resize handles
 * are untouched; this only decides visibility.
 */
export function fitAuxiliaryPanes(
  panes: ReaderAuxiliaryPanes,
  fit: AuxiliaryPaneFit,
  justOpened: AuxiliaryPane | null,
): ReaderAuxiliaryPanes {
  if (!panes.brief || !panes.notes) return panes;

  const single = (): ReaderAuxiliaryPanes =>
    justOpened === 'brief' ? { brief: true, notes: false } : { brief: false, notes: true };

  if (!auxiliaryPanesInline(fit.mode)) return single();

  const budget = readerBudget(fit.mode, {
    widths: fit.widths,
    briefOpen: true,
    notesOpen: true,
    railCollapsed: fit.railCollapsed,
  });
  const docMin = documentMinWidth(fit.mode);
  const fitted = fitPaneWidths(
    budget.inline,
    fit.availableWidth - budget.handles * PANE_HANDLE_WIDTH,
    docMin,
  );

  return fitted.doc >= docMin ? panes : single();
}

export const DEFAULT_PANE_STATE: ReaderPaneState = {
  rail: RAIL_WIDTH.default,
  brief: BRIEF_WIDTH.default,
  notes: NOTES_WIDTH.default,
  railCollapsed: false,
};

export const DEFAULT_PANE_WIDTHS: ReaderPaneWidths = {
  rail: RAIL_WIDTH.default,
  brief: BRIEF_WIDTH.default,
  notes: NOTES_WIDTH.default,
};

/**
 * The document's minimum measure for a shell mode. Below the overlay point the
 * brief and notes float over the document, so the document may take the room a
 * narrow window gives it; `tight` gives up ten more pixels.
 */
export function documentMinWidth(mode: ShellMode): number {
  if (mode === 'tight') return 300;
  if (mode === 'narrow') return 320;
  return 420;
}

/** Round and clamp a width; non-finite input falls back to the minimum. */
export function clampPaneWidth(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.round(Math.min(max, Math.max(min, value)));
}

/** Below this the brief and notes float over the document instead of a column. */
export function auxiliaryPanesInline(mode: ShellMode): boolean {
  return mode === 'full' || mode === 'compact';
}

/** The open panes and the rail state the budget is read from. */
export interface ReaderBudgetInput {
  widths: ReaderPaneWidths;
  briefOpen: boolean;
  notesOpen: boolean;
  railCollapsed: boolean;
}

/**
 * How one shell mode spends the body width on the live reader.
 *
 * `inline` holds only the panes that take layout width, so it is exactly what
 * `fitPaneWidths` may reserve: a closed pane is 0, and in `narrow`/`tight` the
 * brief and notes are absolute overlays and therefore 0 too. `overlay` keeps
 * each floating pane's own clamped stored width so opening the brief does not
 * shrink the document. `handles` counts only the separators the DOM renders: a
 * full-mode, uncollapsed rail; and an inline, open auxiliary pane. Overlay and
 * collapsed panes never reserve a handle.
 */
export interface ReaderBudget {
  inline: ReaderPaneWidths;
  overlay: ReaderOverlayWidths;
  handles: number;
}

/** The width each floating pane keeps when it is an overlay. */
export interface ReaderOverlayWidths {
  brief: number;
  notes: number;
}

export function readerBudget(mode: ShellMode, input: ReaderBudgetInput): ReaderBudget {
  const auxInline = auxiliaryPanesInline(mode);
  const inlineRail = input.railCollapsed
    ? 0
    : mode === 'full'
      ? input.widths.rail
      : RAIL_GLYPH_WIDTH;

  const inline: ReaderPaneWidths = {
    rail: inlineRail,
    brief: auxInline && input.briefOpen ? input.widths.brief : 0,
    notes: auxInline && input.notesOpen ? input.widths.notes : 0,
  };

  const overlay: ReaderOverlayWidths = {
    brief:
      !auxInline && input.briefOpen
        ? clampPaneWidth(input.widths.brief, BRIEF_WIDTH.min, BRIEF_WIDTH.max)
        : 0,
    notes:
      !auxInline && input.notesOpen
        ? clampPaneWidth(input.widths.notes, NOTES_WIDTH.min, NOTES_WIDTH.max)
        : 0,
  };

  const handles =
    (mode === 'full' && !input.railCollapsed ? 1 : 0) +
    (auxInline && input.briefOpen ? 1 : 0) +
    (auxInline && input.notesOpen ? 1 : 0);

  return { inline, overlay, handles };
}

export interface FittedPaneWidths extends ReaderPaneWidths {
  /** Width the document keeps once the panes have given way. */
  doc: number;
}

/**
 * Shrink panes toward their minimums until the document keeps `docMin`.
 *
 * `availableWidth` is the space left for panes and document after the visible
 * separators (`PANE_HANDLE_WIDTH` each); a closed pane is passed as 0. The
 * order is brief, then notes, then rail: the brief is the most secondary
 * surface and the rail is the last to give way. A pane passed below its own
 * minimum (the glyph strip, a closed pane) is never raised. The stored widths
 * are not mutated.
 *
 * If even every pane at its floor cannot leave `docMin`, the panes stay at
 * their floors and the returned `doc` is the honest, possibly negative, result
 * clamped at 0; the caller decides to scroll rather than clip.
 */
export function fitPaneWidths(
  widths: ReaderPaneWidths,
  availableWidth: number,
  docMin: number,
): FittedPaneWidths {
  const fitted: ReaderPaneWidths = {
    rail: widths.rail,
    brief: widths.brief,
    notes: widths.notes,
  };

  if (!Number.isFinite(availableWidth) || availableWidth <= 0) {
    return { ...fitted, doc: Math.max(0, docMin) };
  }

  let excess = fitted.rail + fitted.brief + fitted.notes + docMin - availableWidth;
  if (excess <= 0) {
    return { ...fitted, doc: availableWidth - fitted.rail - fitted.brief - fitted.notes };
  }

  const give = (pane: keyof ReaderPaneWidths, min: number): void => {
    if (excess <= 0) return;
    const value = fitted[pane];
    const floor = Math.min(value, min);
    const take = Math.min(value - floor, excess);
    fitted[pane] = value - take;
    excess -= take;
  };

  give('brief', BRIEF_WIDTH.min);
  give('notes', NOTES_WIDTH.min);
  give('rail', RAIL_WIDTH.min);

  return {
    ...fitted,
    doc: Math.max(0, availableWidth - fitted.rail - fitted.brief - fitted.notes),
  };
}

/**
 * Persisted state, or the defaults when storage is absent, malformed or
 * written by a different layout version.
 *
 * The pre-notes payload held only `{ rail, brief }`; a missing `notes` takes
 * its default instead of failing the whole read, and an out-of-range width is
 * clamped rather than thrown away.
 */
export function readPaneState(): ReaderPaneState {
  const defaults = { ...DEFAULT_PANE_STATE };
  try {
    const raw = window.localStorage.getItem(PANE_STORAGE_KEY);
    if (raw === null) return defaults;

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return defaults;
    }

    const result = storedPaneSchema.safeParse(parsed);
    if (!result.success) return defaults;

    const stored = result.data;
    return {
      rail: storedWidth(stored.rail, defaults.rail, RAIL_WIDTH),
      brief: storedWidth(stored.brief, defaults.brief, BRIEF_WIDTH),
      notes: storedWidth(stored.notes, defaults.notes, NOTES_WIDTH),
      railCollapsed: stored.railCollapsed === true,
    };
  } catch {
    return defaults;
  }
}

/** Best-effort persistence; a locked-down storage must not break the reader. */
export function writePaneState(state: ReaderPaneState): void {
  try {
    window.localStorage.setItem(PANE_STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Persistence is optional; the current session keeps its widths.
  }
}

const storedPaneSchema = z.object({
  rail: z.number().optional(),
  brief: z.number().optional(),
  notes: z.number().optional(),
  railCollapsed: z.boolean().optional(),
});

function storedWidth(
  value: number | undefined,
  fallback: number,
  range: { min: number; max: number },
): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return clampPaneWidth(value, range.min, range.max);
}
