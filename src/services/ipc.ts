/**
 * The single IPC boundary for renderer -> Rust commands.
 *
 * In Tauri the call goes through `@tauri-apps/api/core`; in a browser it is
 * dispatched to `ipcRegistry`, so `npm run dev` and browser tests work without
 * Rust. Every response is parsed against the command's zod schema, and every
 * failure reaches callers as a typed `IpcError`.
 *
 * Both backends are imported on demand. The browser registry pulls in the whole
 * browser-mode service tree, so loading it eagerly would make the desktop boot
 * fetch modules it never uses.
 */

import type { AppInfo } from './contracts';
import { IpcError, parseCommandResult, resultSchemaFor, toCommandError } from './contracts';

declare global {
  interface Window {
    /** Injected by the Tauri runtime; absent in a plain browser. */
    __TAURI_INTERNALS__?: unknown;
  }
}

export function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && window.__TAURI_INTERNALS__ !== undefined;
}

async function invokeTauriCommand(command: string, payload: unknown): Promise<unknown> {
  const { invoke } = await import('@tauri-apps/api/core');
  // The payload is validated again by the Rust-side checks; Tauri accepts an object.
  return invoke(command, payload as Record<string, unknown> | undefined);
}

/**
 * Invokes a Rust command and returns its parsed result.
 *
 * @throws {IpcError} when the command fails or its response fails the schema.
 */
export async function invoke<T>(command: string, payload?: unknown): Promise<T> {
  let raw: unknown;
  try {
    raw = isTauriRuntime()
      ? await invokeTauriCommand(command, payload)
      : await (await import('./ipcRegistry')).dispatchCommand(command, payload);
  } catch (error) {
    throw toCommandError(error);
  }

  const schema = resultSchemaFor(command);
  if (schema === undefined) {
    throw new IpcError({
      code: 'E_INTERNAL',
      message: `No response contract is registered for the "${command}" command.`,
    });
  }

  // The schema above establishes the runtime shape; T is the same schema's output.
  return parseCommandResult(schema, raw) as T;
}

/** Typed wrapper for `app_info`. */
export function appInfo(): Promise<AppInfo> {
  return invoke<AppInfo>('app_info');
}
