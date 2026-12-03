/**
 * Pure pieces of the reader's keyboard map (UX 15).
 *
 * The window handler in `ReaderPage` and the `?` shortcut sheet share this
 * module, so the sheet can only ever print keys the handler acts on. None of
 * these helpers touch the DOM or React; the target check is duck-typed on the
 * event target so it stays testable in the node test environment.
 */

export interface ShortcutEntry {
  /** Keys as the sheet prints them. */
  keys: string;
  action: string;
}

/**
 * Every shortcut the reader implements. The sheet renders this list verbatim;
 * nothing else belongs here until the handler below acts on it.
 */
export const READER_SHORTCUTS: readonly ShortcutEntry[] = [
  { keys: 'j / k', action: 'Next / previous claim in the brief' },
  { keys: 'Enter', action: 'Jump to the active claim’s quote' },
  { keys: 'b', action: 'Show or hide the brief pane' },
  { keys: 'm', action: 'Show or hide the notes pane' },
  { keys: 'n', action: 'New note in the notes pane' },
  { keys: '/', action: 'Focus the search box' },
  { keys: 'Ctrl+F', action: 'Find in the document' },
  { keys: 'Tab', action: 'Focus the selection toolbar while text is selected' },
  { keys: '0', action: 'Fit the page in the document' },
  { keys: '?', action: 'Show or hide this list' },
  { keys: 'Esc', action: 'Clear the highlight, close the selection, or a pane' },
];

/** Elements whose typing must never be read as a single-letter shortcut. */
const TEXT_TAGS: ReadonlySet<string> = new Set(['INPUT', 'TEXTAREA', 'SELECT']);

/**
 * True when a key event came from a field the user is typing in. The check
 * reads the shape the DOM exposes, so a detached or synthetic target (null,
 * `window`) is simply not a field.
 */
export function shouldIgnoreShortcut(target: unknown): boolean {
  if (typeof target !== 'object' || target === null) return false;

  // The event target is a DOM node at runtime; read only the two fields here.
  const { tagName, isContentEditable } = target as {
    tagName?: unknown;
    isContentEditable?: unknown;
  };

  if (isContentEditable === true) return true;
  return typeof tagName === 'string' && TEXT_TAGS.has(tagName.toUpperCase());
}

/**
 * True when the event target already handles Enter (or Space) itself: a
 * button, a link, a summary, or anything carrying an interactive ARIA role.
 * The window-level Enter shortcut must skip these or a focused claim row fires
 * twice, once from the browser and once from the handler.
 */
export function isInteractiveTarget(target: unknown): boolean {
  if (typeof target !== 'object' || target === null) return false;

  const { tagName, isContentEditable } = target as {
    tagName?: unknown;
    isContentEditable?: unknown;
  };

  if (isContentEditable === true) return true;
  if (typeof tagName === 'string') {
    const tag = tagName.toUpperCase();
    if (tag === 'BUTTON' || tag === 'A' || tag === 'SUMMARY') return true;
  }

  const getAttribute = (target as { getAttribute?: unknown }).getAttribute;
  if (typeof getAttribute !== 'function') return false;

  // Duck-typed so the check stays testable without a DOM implementation.
  const role = (getAttribute as (name: string) => unknown).call(target, 'role');
  return role === 'button' || role === 'link' || role === 'menuitem' || role === 'tab';
}

/**
 * Where `j`/`k` lands, wrapping at both ends. A missing active claim (-1)
 * starts at the first claim for `j` and the last for `k`.
 */
export function claimStep(currentIndex: number, key: 'j' | 'k', length: number): number {
  if (length <= 0) return -1;
  if (currentIndex < 0 || currentIndex >= length) return key === 'j' ? 0 : length - 1;
  const offset = key === 'j' ? 1 : -1;
  return (currentIndex + offset + length) % length;
}
