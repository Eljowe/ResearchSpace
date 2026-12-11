/**
 * Application-wide zoom persistence and runtime application.
 *
 * On desktop (Tauri WebView2 / WKWebView / WebKitGTK), zoom uses the native
 * webview `setZoom` API so text, PDF canvases, SVG icons, and pointer
 * coordinates (React Flow board, PDF selection) all scale together crisply.
 * In browser dev mode (`npm run dev`), where no Tauri webview exists, it falls
 * back to CSS `zoom` on `<html>`.
 */

import { APP_ZOOM_DEFAULT, clampAppZoom, parseAppZoom } from '../lib/layout/appZoom';
import { isTauriRuntime } from './ipc';

export const APP_ZOOM_KEY = 'researchSpace.zoom';

/** Read the saved zoom factor; missing or invalid values return 1.0 (100%). */
export function readAppZoom(): number {
  try {
    return parseAppZoom(window.localStorage.getItem(APP_ZOOM_KEY));
  } catch {
    return APP_ZOOM_DEFAULT;
  }
}

/** Persist the zoom factor without letting denied storage throw into the shell. */
export function writeAppZoom(zoom: number): void {
  const clamped = clampAppZoom(zoom);
  try {
    window.localStorage.setItem(APP_ZOOM_KEY, String(clamped));
  } catch {
    // Storage is optional; the zoom still applies for this session.
  }
}

/** Apply `zoom` to the current Tauri webview, or fall back to CSS `zoom` in browser mode. */
export async function applyAppZoom(zoom: number): Promise<void> {
  const clamped = clampAppZoom(zoom);
  document.documentElement.dataset.zoom = String(Math.round(clamped * 100));

  if (isTauriRuntime()) {
    try {
      const { getCurrentWebview } = await import('@tauri-apps/api/webview');
      await getCurrentWebview().setZoom(clamped);
      return;
    } catch {
      // Fall back to CSS zoom if the webview permission or runtime is unavailable.
    }
  }

  document.documentElement.style.zoom = clamped === APP_ZOOM_DEFAULT ? '' : String(clamped);
}
