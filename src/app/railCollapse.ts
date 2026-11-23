/**
 * The shell rail's collapsed preference.
 *
 * The state is mirrored onto `<html data-rail="collapsed">`, the same way
 * `useShellMode` mirrors `data-shell`, so the stylesheet owns the hiding and
 * `main.tsx` can restore the choice before the first render. Storage is
 * optional: a browser that refuses it keeps the choice for this session only.
 */

export const RAIL_COLLAPSED_KEY = 'researchSpace.railCollapsed';

/** Reads the stored choice; a missing or unreadable value means expanded. */
export function readRailCollapsed(): boolean {
  try {
    return window.localStorage.getItem(RAIL_COLLAPSED_KEY) === 'true';
  } catch {
    return false;
  }
}

/** Stores the choice without letting a denied storage throw into the shell. */
export function writeRailCollapsed(collapsed: boolean): void {
  try {
    window.localStorage.setItem(RAIL_COLLAPSED_KEY, collapsed ? 'true' : 'false');
  } catch {
    // Storage is optional; the choice still applies for this session.
  }
}

/** Keep `<html data-rail>` in step with the state the CSS keys off. */
export function applyRailState(collapsed: boolean): void {
  if (collapsed) document.documentElement.dataset.rail = 'collapsed';
  else delete document.documentElement.dataset.rail;
}
