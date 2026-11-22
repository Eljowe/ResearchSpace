/**
 * Startup first-paint gate (bug: cold start sometimes revealed an empty window).
 *
 * The shell commits before a lazy route chunk resolves, so mounting the shell is
 * not the same as having something to show. Readiness waits for the routed
 * content to paint, not for the mount effect to run.
 *
 * Pure DOM helpers: no React, no Tauri, and no timers besides animation frames.
 */

/** How long the gate waits before releasing the splash anyway. */
export const FIRST_CONTENT_TIMEOUT_MS = 2500;

/** Frame source, injectable so tests can drive the clock without real waits. */
export interface FrameScheduler {
  now: () => number;
  requestFrame: (callback: () => void) => number;
}

const browserFrames: FrameScheduler = {
  now: () => performance.now(),
  requestFrame: (callback) => requestAnimationFrame(callback),
};

/**
 * True when `el` holds something a user can see: a child element and a
 * non-zero box. The router's Suspense placeholder (`aria-busy="true"`) does not
 * count: the shell painted, but the route chunk has not arrived yet.
 */
export function contentPainted(el: Element | null): boolean {
  if (el === null) return false;

  const child = el.firstElementChild;
  if (child === null) return false;
  if (child.getAttribute('aria-busy') === 'true') return false;

  const box = el.getBoundingClientRect();
  return box.width > 0 && box.height > 0;
}

/**
 * Resolves true once `contentPainted(root)` holds, polling on animation frames.
 * Resolves false when the timeout passes, `root` is gone, or `root` never
 * existed; callers release the splash either way.
 */
export function waitForFirstContent(
  root: Element | null,
  timeoutMs = FIRST_CONTENT_TIMEOUT_MS,
  frames: FrameScheduler = browserFrames,
): Promise<boolean> {
  const deadline = frames.now() + timeoutMs;

  return new Promise((resolve) => {
    let settled = false;

    const settle = (painted: boolean): void => {
      if (settled) return;
      settled = true;
      resolve(painted);
    };

    const check = (): void => {
      if (contentPainted(root)) {
        settle(true);
        return;
      }
      // Unmounted (or never mounted) shell: no point waiting for the timeout.
      if (root === null || !root.isConnected) {
        settle(false);
        return;
      }
      if (frames.now() >= deadline) {
        settle(false);
        return;
      }
      frames.requestFrame(check);
    };

    check();
  });
}
