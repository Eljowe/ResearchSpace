/**
 * One way to move focus to the shell's search box.
 *
 * The input belongs to `App`'s topbar, while `/` is pressed in the reader (and
 * may be pressed anywhere later). The reader asks the shell through this event
 * instead of keeping a second copy of the focus logic; `App` owns the ref and
 * the focusing.
 */
export const FOCUS_SEARCH_EVENT = 'researchSpace:focus-search';

export function requestSearchFocus(): void {
  window.dispatchEvent(new Event(FOCUS_SEARCH_EVENT));
}
