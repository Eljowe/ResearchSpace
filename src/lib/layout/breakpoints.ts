/**
 * Width breakpoints for the whole renderer, in one place.
 *
 * The CSS never repeats these numbers: `main.tsx` (before the first render) and
 * `app/useShellMode.ts` (on every resize) write the mode to
 * `<html data-shell="…">`, and the shell rules in `styles/base.css` key off
 * that attribute. Every other surface reads the same values from here.
 *
 * Pure and deterministic: no React, no DOM, no I/O, so the table is testable
 * without a browser.
 */

/**
 * Minimum window width of each shell mode, showing the widest first.
 *
 * | Mode      | Width        | Rail                          | Topbar                              |
 * | --------- | ------------ | ----------------------------- | ----------------------------------- |
 * | `full`    | >= 1100      | 176 px, labels                | name, search, chip, model pill      |
 * | `compact` | 900 - 1099   | 64 px, icons, labels for AT   | name stays, search may shrink       |
 * | `narrow`  | 720 - 899    | 56 px, icons                  | name and Ctrl K hint hidden         |
 * | `tight`   | 640 - 719    | 48 px, icons                  | search, chip and pill truncate      |
 */
export const SHELL_BREAKPOINTS = {
  full: 1100,
  compact: 900,
  narrow: 720,
  tight: 640,
} as const;

export type ShellMode = keyof typeof SHELL_BREAKPOINTS;

/**
 * Reader breakpoints, kept beside the shell's so the reader never invents a
 * second ladder. `features/reader/paneLayout.ts` reads these numbers; the
 * reader CSS keys off `<html data-shell>` instead of repeating them.
 *
 * `rails` matches `SHELL_BREAKPOINTS.full`: from 1100 up the section rail keeps
 * its labels and the annotation inspector sits inline in it; below, the rail
 * is a 48 px glyph strip and the inspector opens as a 280 px flyout.
 * `overlay` matches `SHELL_BREAKPOINTS.compact`: below it the brief and notes
 * panes float over the document instead of taking a column.
 */
export const READER_BREAKPOINTS = {
  /** The brief becomes an overlay instead of a column. */
  overlay: 900,
  /** Both side rails (sections and brief) fit beside the document. */
  rails: 1100,
  /** The notes margin can sit beside the brief. */
  auxiliary: 1680,
} as const;

/**
 * The shell mode for a window width.
 *
 * A non-finite width (a missing measurement rather than a narrow window) and a
 * width below the supported 640 px minimum resolve to `tight`: the smallest
 * rail and the most room for the content, so an unknown viewport never clips a
 * control.
 */
export function shellModeFor(width: number): ShellMode {
  if (!Number.isFinite(width)) return 'tight';
  if (width < SHELL_BREAKPOINTS.narrow) return 'tight';
  if (width < SHELL_BREAKPOINTS.compact) return 'narrow';
  if (width < SHELL_BREAKPOINTS.full) return 'compact';
  return 'full';
}
