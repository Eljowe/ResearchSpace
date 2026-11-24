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
import { READER_BREAKPOINTS, type ShellMode } from '../../lib/layout/breakpoints';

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
export const BRIEF_WIDTH = { min: 280, max: 520, default: 340 } as const;
export const NOTES_WIDTH = { min: 260, max: 560, default: 300 } as const;

/**
 * Viewport width from which the brief and the notes margin may both stay open.
 * Below it only one is open: the one the user just opened, or the notes margin
 * when the width changed with neither opened just now.
 */
export const AUXILIARY_PANE_BREAKPOINT = READER_BREAKPOINTS.auxiliary;

/** The two panes beside the document; the rail is always present. */
export type AuxiliaryPane = 'brief' | 'notes';

export interface ReaderAuxiliaryPanes {
  brief: boolean;
  notes: boolean;
}

/**
 * The auxiliary panes to keep open at a given viewport width.
 *
 * Below the breakpoint only one is open: the one the user just opened
 * (`justOpened`), or, when the width changed with neither opened just now, the
 * notes margin, because the document and its notes are the reading surface and
 * the brief is secondary. The persisted widths, the toggles and the resize
 * handles are untouched; this only decides visibility.
 */
export function fitAuxiliaryPanes(
  panes: ReaderAuxiliaryPanes,
  viewportWidth: number,
  justOpened: AuxiliaryPane | null,
): ReaderAuxiliaryPanes {
  if (!panes.brief || !panes.notes) return panes;
  if (!Number.isFinite(viewportWidth) || viewportWidth >= AUXILIARY_PANE_BREAKPOINT) return panes;
  return justOpened === 'brief' ? { brief: true, notes: false } : { brief: false, notes: true };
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
