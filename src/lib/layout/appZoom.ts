/**
 * Pure application-wide UI zoom math and keyboard shortcut mapping.
 *
 * Keeps zoom values on predictable 10% steps between 70% and 150% without
 * floating-point drift, and maps standard Ctrl/Cmd zoom chords (`+`, `=`, `-`,
 * `0`) without colliding with bare single-key shortcuts like the reader's `0`.
 */

export const APP_ZOOM_MIN = 0.7;
export const APP_ZOOM_MAX = 1.5;
export const APP_ZOOM_DEFAULT = 1;
export const APP_ZOOM_STEP = 0.1;

export type AppZoomDirection = 'in' | 'out';
export type AppZoomAction = AppZoomDirection | 'reset';

export interface ZoomKeyLike {
  readonly key: string;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly altKey: boolean;
}

/** Round to two decimal places so repeated 0.1 steps stay exact (e.g. 1.2, not 1.2000000000000002). */
function roundTwo(value: number): number {
  return Math.round(value * 100) / 100;
}

/** Clamp any numeric zoom factor to the supported `[0.7, 1.5]` range. */
export function clampAppZoom(value: number): number {
  if (!Number.isFinite(value)) return APP_ZOOM_DEFAULT;
  return roundTwo(Math.min(APP_ZOOM_MAX, Math.max(APP_ZOOM_MIN, value)));
}

/** Parse a stored zoom string; missing or invalid values fall back to 1.0 (100%). */
export function parseAppZoom(raw: string | null | undefined): number {
  if (typeof raw !== 'string') return APP_ZOOM_DEFAULT;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return APP_ZOOM_DEFAULT;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed <= 0) return APP_ZOOM_DEFAULT;
  return clampAppZoom(parsed);
}

/** Step the current zoom factor up or down by one 10% increment, clamped to bounds. */
export function stepAppZoom(current: number, direction: AppZoomDirection): number {
  const base = clampAppZoom(current);
  const delta = direction === 'in' ? APP_ZOOM_STEP : -APP_ZOOM_STEP;
  return clampAppZoom(base + delta);
}

/** Format a zoom factor as a whole-number percentage label, e.g. `"110%"`. */
export function formatAppZoom(zoom: number): string {
  return `${Math.round(clampAppZoom(zoom) * 100)}%`;
}

/**
 * Recognise standard application zoom shortcuts (`Ctrl/Cmd +`, `=`, `-`, `0`).
 * Requires Ctrl or Meta and rejects Alt so AltGr combinations on European
 * keyboards are never hijacked.
 */
export function zoomActionForKey(event: ZoomKeyLike): AppZoomAction | null {
  if ((!event.ctrlKey && !event.metaKey) || event.altKey) return null;
  if (event.key === '+' || event.key === '=') return 'in';
  if (event.key === '-' || event.key === '_') return 'out';
  if (event.key === '0') return 'reset';
  return null;
}
