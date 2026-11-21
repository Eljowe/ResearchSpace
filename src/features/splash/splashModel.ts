/**
 * Splash boot sequence (TASKS M6-10, UX 12.1).
 *
 * Pure functions only: no React, no timers, no Tauri. `SplashPage` renders what
 * these return and owns the elapsed-time ticking; the Rust side owns the window
 * handover (`src-tauri/src/lib.rs`).
 *
 * The renderer cannot observe Rust's database and migration steps directly —
 * `setup` finishes before the splash loads. The sequence is therefore a paced
 * report of the same three phases, ending at `ready`, while the main window is
 * revealed by the frontend's `app:ready` event or the Rust 10 s cap.
 */

/** The three status lines from UX 12.1, in order. */
export const BOOT_PHASES = ['opening-database', 'migrations', 'ready'] as const;

export type BootPhase = (typeof BOOT_PHASES)[number];

/** One timed status step. */
export interface BootStep {
  phase: BootPhase;
  /** Milliseconds after the splash mounted. */
  afterMs: number;
  label: string;
}

/** The paced sequence; the last step is the resting state. */
export const BOOT_STEPS: readonly BootStep[] = [
  { phase: 'opening-database', afterMs: 0, label: 'Opening database' },
  { phase: 'migrations', afterMs: 400, label: 'Applying migrations' },
  { phase: 'ready', afterMs: 1_000, label: 'Ready' },
];

/** Wordmark text. */
export const APP_NAME = 'researchSpace';

/**
 * Version shown on the splash. Kept in step with `package.json` and
 * `src-tauri/tauri.conf.json`; the splash window loads before `app_info` can be
 * awaited, so a constant is the honest source here.
 */
export const APP_VERSION = '0.1.0';

/** The phase reached after `elapsedMs` of boot. */
export function phaseAt(elapsedMs: number): BootPhase {
  let phase: BootPhase = 'opening-database';
  for (const step of BOOT_STEPS) {
    if (elapsedMs >= step.afterMs) phase = step.phase;
  }
  return phase;
}

/** The status line for a phase. */
export function statusText(phase: BootPhase): string {
  return BOOT_STEPS.find((step) => step.phase === phase)?.label ?? 'Ready';
}

/** The next phase; `ready` stays put. */
export function nextPhase(phase: BootPhase): BootPhase {
  const index = BOOT_PHASES.indexOf(phase);
  return BOOT_PHASES[Math.min(index + 1, BOOT_PHASES.length - 1)] ?? 'ready';
}

/** What the splash shows: the boot steps, or a failure with its code. */
export type SplashView = { kind: 'booting'; phase: BootPhase } | { kind: 'failed'; code: string };

/** Chooses the view from the phase and an optional failure code. */
export function splashView(phase: BootPhase, failureCode: string | null): SplashView {
  return failureCode === null ? { kind: 'booting', phase } : { kind: 'failed', code: failureCode };
}

/** One line for the failure state. */
export function failureText(code: string): string {
  return `Startup failed · ${code}`;
}
