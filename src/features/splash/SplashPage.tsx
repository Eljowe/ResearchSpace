/**
 * Splash window (TASKS M6-10, UX 12.1).
 *
 * Rendered at `#/splash` in the frameless, always-on-top window declared in
 * `tauri.conf.json`; the main window starts hidden and `src/app/App.tsx`
 * announces `app:ready` from the shell so Rust can hand over. This page owns the
 * visible sequence only: wordmark, version, three status lines, and a failure
 * state when the splash URL carries `?error=E_...`.
 *
 * Reduced motion: the pulse is a CSS animation that base.css disables under
 * `prefers-reduced-motion`; the status text still updates either way.
 */

import { useCallback, useEffect, useMemo, useState, type JSX } from 'react';
import { z } from 'zod';
import { isTauriRuntime } from '../../services/ipc';
import {
  APP_NAME,
  APP_VERSION,
  BOOT_STEPS,
  failureText,
  phaseAt,
  splashView,
  statusText,
  type BootPhase,
} from './splashModel';

/** Error codes are `E_` plus upper-case words, as in `src-tauri/src/error.rs`. */
const errorCodeSchema = z.string().regex(/^E_[A-Z0-9_]{1,48}$/);

/** `#/splash?error=E_DB` in the splash window's URL; null when absent or invalid. */
function readFailureCode(): string | null {
  if (typeof window === 'undefined') return null;
  const hash = window.location.hash;
  const queryIndex = hash.indexOf('?');
  if (queryIndex === -1) return null;

  const raw = new URLSearchParams(hash.slice(queryIndex + 1)).get('error');
  const parsed = errorCodeSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

/** Closes every window, which ends the desktop app; a browser no-op fallback. */
async function exitApp(): Promise<void> {
  if (!isTauriRuntime()) {
    window.close();
    return;
  }
  try {
    const { getAllWindows } = await import('@tauri-apps/api/window');
    const windows = await getAllWindows();
    await Promise.all(windows.map((view) => view.close()));
  } catch {
    window.close();
  }
}

export default function SplashPage(): JSX.Element {
  const failureCode = useMemo(readFailureCode, []);
  const [phase, setPhase] = useState<BootPhase>(() => phaseAt(0));

  useEffect(() => {
    if (failureCode !== null) return undefined;

    const started = performance.now();
    const timer = window.setInterval(() => {
      const next = phaseAt(performance.now() - started);
      setPhase(next);
      if (next === 'ready') window.clearInterval(timer);
    }, 120);
    return () => window.clearInterval(timer);
  }, [failureCode]);

  const exit = useCallback(() => {
    void exitApp();
  }, []);

  const view = splashView(phase, failureCode);
  const currentIndex = BOOT_STEPS.findIndex((step) => step.phase === phase);

  return (
    <div className="splash" data-tauri-drag-region>
      <div className="splash__mark" aria-hidden="true">
        rS
      </div>
      <p className="splash__name">
        {APP_NAME} <span>{APP_VERSION}</span>
      </p>

      {view.kind === 'failed' ? (
        <>
          <p className="splash__status splash__status--error" role="alert">
            {failureText(view.code)}
          </p>
          <p className="splash__hint">
            The library database could not be opened. The developer detail is in the local log;
            close the app and try again.
          </p>
          <button type="button" className="btn btn--sm" onClick={exit}>
            Exit
          </button>
        </>
      ) : (
        <>
          <p className="splash__status" role="status" aria-live="polite">
            <span
              className={
                view.phase === 'ready' ? 'splash__pulse splash__pulse--ready' : 'splash__pulse'
              }
              aria-hidden="true"
            />
            {statusText(view.phase)}
          </p>
          <div className="splash__steps" aria-hidden="true">
            {BOOT_STEPS.map((step, index) => (
              <span
                key={step.phase}
                className={
                  index <= currentIndex ? 'splash__step splash__step--done' : 'splash__step'
                }
              />
            ))}
          </div>
        </>
      )}
    </div>
  );
}
