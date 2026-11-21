/**
 * Splash window controller (TASKS M6-10, UX 12.1).
 *
 * The splash itself is static: `index.html` paints `#boot-splash` from inline
 * HTML and CSS before any module loads, so a cold dev boot or a module failure
 * can never leave an empty window. This page draws no splash; it drives that
 * static one:
 *
 * - normal boot: renders nothing into `#root` and ticks the phase labels into
 *   `#boot-splash-status`, so the live region still announces opening database
 *   → migrations → ready;
 * - failure (`?error=E_...`): replaces the boot block inside `#boot-splash` with
 *   the failure surface (message, hint, Exit). The failure path can only happen
 *   once this module has run, so the static brand and its styles are present.
 *
 * The mark and its styles live in `index.html`; nothing here duplicates them.
 */

import { useEffect, useMemo, type JSX } from 'react';
import { z } from 'zod';
import { errorMessage } from '../../lib/errors';
import { isTauriRuntime } from '../../services/ipc';
import { phaseAt, statusText, type BootPhase } from './splashModel';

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

/** Id of the static status line in `index.html`. */
const STATUS_ID = 'boot-splash-status';

/** Writes a phase into the static splash: the label and the ready dot. */
function applyPhase(phase: BootPhase): void {
  const status = document.getElementById(STATUS_ID);
  if (status !== null) status.textContent = statusText(phase);

  const pulse = document.querySelector<HTMLElement>('.boot-splash__pulse');
  if (pulse !== null) {
    pulse.classList.toggle('boot-splash__pulse--ready', phase === 'ready');
  }
}

/** Copy that stays on the static failure surface; the code carries the detail. */
const FAILURE_HINT = 'The developer detail is in the local log; close the app and try again.';

/** Swaps the static boot block for the failure surface, keeping the brand. */
function showFailure(host: HTMLElement, code: string, onExit: () => void): void {
  host.querySelector('.boot-splash__boot')?.remove();

  const failure = document.createElement('div');
  failure.className = 'boot-splash__failure';

  const message = document.createElement('p');
  message.className = 'boot-splash__status boot-splash__status--error';
  message.setAttribute('role', 'alert');
  message.textContent = errorMessage({ code });

  const hint = document.createElement('p');
  hint.className = 'boot-splash__hint';
  hint.textContent = FAILURE_HINT;

  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'boot-splash__exit';
  button.textContent = 'Exit';
  button.addEventListener('click', onExit);

  failure.append(message, hint, button);
  host.append(failure);
}

export default function SplashPage(): JSX.Element | null {
  const failureCode = useMemo(readFailureCode, []);

  useEffect(() => {
    if (failureCode !== null) return undefined;

    const started = performance.now();
    applyPhase(phaseAt(0));
    const timer = window.setInterval(() => {
      const next = phaseAt(performance.now() - started);
      applyPhase(next);
      if (next === 'ready') window.clearInterval(timer);
    }, 120);
    return () => window.clearInterval(timer);
  }, [failureCode]);

  useEffect(() => {
    if (failureCode === null) return undefined;
    const host = document.getElementById('boot-splash');
    if (host === null) return undefined;

    const onExit = (): void => {
      void exitApp();
    };
    showFailure(host, failureCode, onExit);
    return () => {
      host.querySelector('.boot-splash__failure')?.remove();
    };
  }, [failureCode]);

  return null;
}
