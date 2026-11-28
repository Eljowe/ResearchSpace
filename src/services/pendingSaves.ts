/**
 * The flush registry for debounced writes (TASKS UI-02).
 *
 * Autosave everywhere in the app is debounced, so the last keystrokes of a note,
 * an annotation comment, a board text card or the board layout live only in a
 * timer until the pause ends. Closing or reloading the window inside that pause
 * used to drop them. Every debounced writer registers one `flush`, and this
 * module runs them all before the window goes away: `pagehide`/`beforeunload` in
 * a browser, and a Tauri `onCloseRequested` hook on the desktop main window.
 *
 * The close path is bounded and never throws. A save that fails, hangs or has no
 * network is abandoned after `CLOSE_FLUSH_TIMEOUT_MS`, the window still closes,
 * and the text survives in the local draft that the writer kept (notes and
 * annotation comments), or is reported on the next open. A failing save can
 * never trap the user in an unclosable window.
 */

import { isTauriRuntime } from './ipc';

/** A debounced writer's one chance to persist before the window closes. */
export interface PendingSave {
  /** A short name for debugging, e.g. `note:abc`; never document text. */
  readonly label: string;
  /** Writes the pending change. May reject; the registry swallows the failure. */
  flush(): void | Promise<void>;
}

export interface PendingSaveFlush {
  /** How many registered saves were run. */
  flushed: number;
  /** How many of them threw or rejected. */
  failed: number;
  /** True when the timeout won and the remaining saves were abandoned. */
  timedOut: boolean;
}

/** How long the window waits for saves before it closes anyway. */
export const CLOSE_FLUSH_TIMEOUT_MS = 2500;

/** Label of the main window from `tauri.conf.json`; the splash has no saves. */
const MAIN_WINDOW_LABEL = 'main';

const entries = new Map<symbol, PendingSave>();

/**
 * Registers one flush; the returned function removes it. Register per mounted
 * editor, so the registry never holds a stale closure after a note changes.
 */
export function registerPendingSave(save: PendingSave): () => void {
  const key = Symbol(save.label);
  entries.set(key, save);
  return () => {
    entries.delete(key);
  };
}

/** Number of registered writers; used by tests and the close path's guards. */
export function pendingSaveCount(): number {
  return entries.size;
}

/**
 * Runs every registered flush and resolves within `timeoutMs`, whatever the
 * writers do. Failures are counted, never rethrown, so the caller can always
 * close the window.
 */
export async function flushPendingSaves(
  timeoutMs: number = CLOSE_FLUSH_TIMEOUT_MS,
): Promise<PendingSaveFlush> {
  // Newest first: child editors register after the container they belong to
  // (a board text card after the board layout), so the card's text commit runs
  // before the layout's write and is included in it.
  const saves = [...entries.values()].reverse();
  if (saves.length === 0) return { flushed: 0, failed: 0, timedOut: false };

  let failed = 0;
  const work = Promise.all(
    saves.map(async (save) => {
      try {
        await save.flush();
      } catch {
        failed += 1;
      }
    }),
  ).then(() => 'done' as const);

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), Math.max(0, timeoutMs));
  });

  const result = await Promise.race([work, timeout]);
  if (timer !== undefined) clearTimeout(timer);

  return { flushed: saves.length - failed, failed, timedOut: result === 'timeout' };
}

/**
 * Installs the window-close flush for the current runtime.
 *
 * Desktop: intercept the main window's close request, run the registered
 * flushes with the bounded timeout, then destroy the window. `destroy` (not
 * `close`) is used so the interception cannot re-enter itself; it needs the
 * `core:window:allow-destroy` capability. The splash window never installs this
 * because it does not mount the shell.
 *
 * Browser: `pagehide` and `beforeunload` start the same flush. A browser
 * unload does not wait for asynchronous work, so the flush is best effort
 * there; local drafts are what guarantee note text survives a browser reload.
 */
export async function installWindowCloseFlush(): Promise<() => void> {
  if (typeof window === 'undefined') return () => {};

  if (isTauriRuntime()) return installDesktopCloseFlush();

  const onHide = (): void => {
    void flushPendingSaves();
  };
  window.addEventListener('pagehide', onHide);
  window.addEventListener('beforeunload', onHide);
  return () => {
    window.removeEventListener('pagehide', onHide);
    window.removeEventListener('beforeunload', onHide);
  };
}

async function installDesktopCloseFlush(): Promise<() => void> {
  const { getCurrentWindow } = await import('@tauri-apps/api/window');
  const current = getCurrentWindow();
  // Only the main window holds the editors; the splash has no pending saves.
  if (current.label !== MAIN_WINDOW_LABEL) return () => {};

  let flushStarted = false;
  const unlisten = await current.onCloseRequested((event) => {
    // The first request is held until the writes land (or time out).
    event.preventDefault();
    if (flushStarted) return;
    flushStarted = true;

    void (async () => {
      try {
        await flushPendingSaves(CLOSE_FLUSH_TIMEOUT_MS);
      } catch {
        // Unreachable by contract, but never block the close on it.
      }
      try {
        await current.destroy();
      } catch {
        // Destroy was refused (permission or a platform error): leave the
        // window open so a second close request can try again rather than
        // leaving a frame that ignores every close.
        flushStarted = false;
      }
    })();
  });

  return unlisten;
}
