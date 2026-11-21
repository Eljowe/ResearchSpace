/**
 * In-process command registry used when the renderer runs without Tauri.
 *
 * `npm run dev` and browser-mode tests dispatch here instead of calling Rust, so
 * the UI stays functional and the same zod contracts are exercised. Handlers
 * return raw payloads; `invoke` parses them, so a fixture that drifts from its
 * schema fails loudly in tests rather than reaching the UI.
 */

import { IpcError, type AppInfo } from './contracts';

export type CommandHandler = (payload: unknown) => unknown | Promise<unknown>;

/** Browser-mode fixture for `app_info`. */
export const APP_INFO_FIXTURE: AppInfo = {
  version: '0.1.0-mock',
  platform: 'browser',
  dataDir: 'memory://researchspace',
};

const DEFAULT_HANDLERS: Readonly<Record<string, CommandHandler>> = {
  app_info: () => APP_INFO_FIXTURE,
};

const handlers = new Map<string, CommandHandler>(Object.entries(DEFAULT_HANDLERS));

/** Registers or replaces a mock handler. */
export function registerCommand(command: string, handler: CommandHandler): void {
  handlers.set(command, handler);
}

export function unregisterCommand(command: string): void {
  handlers.delete(command);
}

/** Restores the default fixture handlers; tests call this between cases. */
export function resetCommandRegistry(): void {
  handlers.clear();
  for (const [command, handler] of Object.entries(DEFAULT_HANDLERS)) {
    handlers.set(command, handler);
  }
}

/**
 * Dispatches a command to its mock handler. An unregistered command rejects
 * with `E_NOT_FOUND` so callers see the same typed failure as a missing file.
 */
export async function dispatchCommand(command: string, payload?: unknown): Promise<unknown> {
  const handler = handlers.get(command);
  if (handler === undefined) {
    throw new IpcError({
      code: 'E_NOT_FOUND',
      message: `No mock handler is registered for the "${command}" command.`,
    });
  }

  return handler(payload);
}
