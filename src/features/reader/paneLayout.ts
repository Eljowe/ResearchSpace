/**
 * Reader pane widths and their persistence (M2-02).
 *
 * Browser mode stores widths in `localStorage`. Tauri mode should swap
 * `readPaneWidths`/`writePaneWidths` for the `store` IPC service
 * (`src/services/store.ts`, key `settings.readerPanes`) once settings exist;
 * the component only depends on this seam.
 */

import { z } from 'zod';

export const PANE_STORAGE_KEY = 'researchSpace.reader.panes.v1';

export interface ReaderPaneWidths {
  rail: number;
  brief: number;
}

export const RAIL_WIDTH = { min: 180, max: 320, default: 220 } as const;
export const BRIEF_WIDTH = { min: 280, max: 520, default: 340 } as const;

/**
 * Viewport width from which the brief and the notes margin may both stay open.
 *
 * With every pane at its widest (320 rail + 520 brief + 300 notes + two 5 px
 * handles) the document still keeps 530 px from 1680 up, so it never falls
 * under the 420 px measure it needs. At 1440 the same set would leave it about
 * 290 px, which squeezes body text into broken words.
 */
export const AUXILIARY_PANE_BREAKPOINT = 1680;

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

export const DEFAULT_PANE_WIDTHS: ReaderPaneWidths = {
  rail: RAIL_WIDTH.default,
  brief: BRIEF_WIDTH.default,
};

const paneWidthsSchema = z
  .object({
    rail: z.number().int().min(RAIL_WIDTH.min).max(RAIL_WIDTH.max),
    brief: z.number().int().min(BRIEF_WIDTH.min).max(BRIEF_WIDTH.max),
  })
  .strict();

/** Round and clamp a width; non-finite input falls back to the minimum. */
export function clampPaneWidth(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.round(Math.min(max, Math.max(min, value)));
}

/**
 * Persisted widths, or the defaults when storage is absent, malformed or
 * written by a different layout version.
 */
export function readPaneWidths(): ReaderPaneWidths {
  try {
    const raw = window.localStorage.getItem(PANE_STORAGE_KEY);
    if (raw === null) return { ...DEFAULT_PANE_WIDTHS };

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { ...DEFAULT_PANE_WIDTHS };
    }

    const result = paneWidthsSchema.safeParse(parsed);
    return result.success ? result.data : { ...DEFAULT_PANE_WIDTHS };
  } catch {
    return { ...DEFAULT_PANE_WIDTHS };
  }
}

/** Best-effort persistence; a locked-down storage must not break the reader. */
export function writePaneWidths(widths: ReaderPaneWidths): void {
  try {
    window.localStorage.setItem(PANE_STORAGE_KEY, JSON.stringify(widths));
  } catch {
    // Persistence is optional; the current session keeps its widths.
  }
}
