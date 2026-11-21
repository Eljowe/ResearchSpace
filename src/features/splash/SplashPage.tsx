/**
 * Splash window (TASKS M6-10, UX 12.1).
 *
 * Rendered at `#/splash` in the frameless, always-on-top window declared in
 * `tauri.conf.json`; the main window starts hidden and `src/app/App.tsx`
 * announces `app:ready` from the shell so Rust can hand over. This page owns the
 * visible sequence only: the paper-stack mark, wordmark, version chip, one
 * progress track, the phased status line, and a failure state when the splash
 * URL carries `?error=E_...`.
 *
 * The mark is inline SVG styled entirely from the tokens, so the splash makes
 * no network request and needs no image or font asset.
 *
 * Reduced motion: the sheet drift, the mount fade and the pulse are CSS
 * animations that base.css disables under `prefers-reduced-motion`; the status
 * text still updates either way.
 */

import { useCallback, useEffect, useMemo, useState, type JSX } from 'react';
import { z } from 'zod';
import { errorMessage } from '../../lib/errors';
import { isTauriRuntime } from '../../services/ipc';
import {
  APP_NAME,
  APP_VERSION,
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

/** Three rounded sheets fanned like a small deck, the front one in the accent. */
function PaperMark(): JSX.Element {
  return (
    <div className="splash__mark" aria-hidden="true">
      <svg
        className="splash__logo"
        viewBox="0 0 72 72"
        width="80"
        height="80"
        aria-hidden="true"
        focusable="false"
      >
        <g className="splash__sheet splash__sheet--back">
          <g className="splash__drift">
            <rect className="splash__card" x="21" y="13" width="30" height="38" rx="5" />
          </g>
        </g>
        <g className="splash__sheet splash__sheet--mid">
          <g className="splash__drift">
            <rect className="splash__card" x="21" y="16" width="30" height="38" rx="5" />
          </g>
        </g>
        <g className="splash__sheet splash__sheet--top">
          <g className="splash__drift">
            <rect
              className="splash__card splash__card--front"
              x="21"
              y="19"
              width="30"
              height="38"
              rx="5"
            />
            <g className="splash__ink">
              <rect x="27" y="27" width="12" height="2.6" rx="1.3" opacity="0.6" />
              <rect x="27" y="33.5" width="18" height="2.2" rx="1.1" opacity="0.4" />
              <rect x="27" y="39" width="14.5" height="2.2" rx="1.1" opacity="0.32" />
              <rect x="27" y="44.5" width="17" height="2.2" rx="1.1" opacity="0.26" />
            </g>
          </g>
        </g>
      </svg>
    </div>
  );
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

  return (
    <div className="splash" data-tauri-drag-region>
      <div className="splash__brand">
        <PaperMark />
        <div className="splash__title">
          <h1 className="splash__name">{APP_NAME}</h1>
          <span className="splash__version">{APP_VERSION}</span>
        </div>
      </div>

      {view.kind === 'failed' ? (
        <div className="splash__failure">
          <p className="splash__status splash__status--error" role="alert">
            {errorMessage({ code: view.code })}
          </p>
          <p className="splash__hint">
            The developer detail is in the local log; close the app and try again.
          </p>
          <button type="button" className="btn btn--sm splash__exit" onClick={exit}>
            Exit
          </button>
        </div>
      ) : (
        <div className="splash__boot">
          <div className="splash__progress" aria-hidden="true">
            <div className="splash__track">
              <div className="splash__fill" data-phase={view.phase} />
            </div>
          </div>
          <p className="splash__status" role="status" aria-live="polite">
            <span
              className={
                view.phase === 'ready' ? 'splash__pulse splash__pulse--ready' : 'splash__pulse'
              }
              aria-hidden="true"
            />
            {statusText(view.phase)}
          </p>
          <p className="splash__tagline">Your local-first research library</p>
        </div>
      )}
    </div>
  );
}
