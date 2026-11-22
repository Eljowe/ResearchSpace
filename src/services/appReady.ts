/**
 * Startup readiness signal (TASKS M6-10).
 *
 * The main window starts hidden. Once its first route has rendered, the shell
 * calls `announceAppReady`: it pings `app_info` (proving the IPC bridge and the
 * Rust setup are live) and then emits `app:ready`, which `src-tauri/src/lib.rs`
 * listens for to reveal the main window and close the splash.
 *
 * Browser mode has no splash and no Rust listener; the app boots straight to the
 * library, so the call is a no-op. Rust's 10 s cap still reveals the window if
 * this never runs or the ping fails.
 */

import { appInfo, isTauriRuntime } from './ipc';
import { backfillSourceBodies } from './search';

let announced = false;

/** Pings the backend and emits `app:ready`; safe to call more than once. */
export async function announceAppReady(): Promise<void> {
  if (announced) return;
  announced = true;

  if (!isTauriRuntime()) return;

  try {
    await appInfo();
    const { emit } = await import('@tauri-apps/api/event');
    await emit('app:ready');
  } catch {
    // Startup is not lost: the Rust hard cap reveals the main window anyway.
  }

  // One sweep per launch so papers imported before body indexing became
  // searchable are picked up. Fire and forget: startup never waits, and errors
  // can carry an id but never paper text, so only the message length is logged.
  void backfillSourceBodies().catch((error: unknown) => {
    console.warn(
      'researchSpace: source body backfill failed',
      error instanceof Error ? error.message.length : 0,
    );
  });
}

/** Test seam: lets a later case announce again. */
export function resetAppReadyAnnouncement(): void {
  announced = false;
}
