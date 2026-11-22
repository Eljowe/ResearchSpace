/**
 * In-process command registry used when the renderer runs without Tauri.
 *
 * `npm run dev` and browser-mode tests dispatch here instead of calling Rust, so
 * the UI stays functional and the same zod contracts are exercised. Handlers
 * return raw payloads; `invoke` parses them, so a fixture that drifts from its
 * schema fails loudly in tests rather than reaching the UI.
 */

import {
  IpcError,
  localLlmCompletePayloadSchema,
  localModelPullPayloadSchema,
  type AppInfo,
} from './contracts';

export type CommandHandler = (payload: unknown) => unknown | Promise<unknown>;

/** Browser-mode fixture for `app_info`. */
export const APP_INFO_FIXTURE: AppInfo = {
  version: '0.1.0-mock',
  platform: 'browser',
  dataDir: 'memory://researchspace',
};

/** The model a `local_llm_complete` fixture names; never trusted beyond an echo. */
function fixtureLocalModel(payload: unknown): string {
  const parsed = localLlmCompletePayloadSchema.safeParse(payload);
  return parsed.success ? parsed.data.model : 'unknown';
}

/** The model a `local_model_pull` fixture names, or empty when it is malformed. */
function fixturePullModel(payload: unknown): string {
  const parsed = localModelPullPayloadSchema.safeParse(payload);
  return parsed.success ? parsed.data.model : '';
}

/** Browser-mode local service: nothing is installed on the machine. */
function notInstalledLocalService() {
  return { mode: 'notInstalled' as const, endpoint: '', running: false, models: [] };
}

const DEFAULT_HANDLERS: Readonly<Record<string, CommandHandler>> = {
  app_info: () => APP_INFO_FIXTURE,
  /**
   * Browser-mode `source_pdf_read`. Delegates to the service's in-memory
   * fallback so an invoke and a direct read answer alike, including the honest
   * `E_NOT_FOUND` when no PDF was dropped in this session. Imported lazily so
   * loading the registry does not pull the whole browser service tree.
   */
  source_pdf_read: async (payload) => {
    const { sourcePdfReadFallback } = await import('./sources');
    return sourcePdfReadFallback(payload);
  },
  /**
   * Browser-mode `llm_key_get`. Answers from the session key map, so a direct
   * invoke and `settings.getKey` agree, including the typed `E_NOT_FOUND` when
   * no key was saved in this session.
   */
  llm_key_get: async (payload) => {
    const { getKeyFallback } = await import('./settings');
    return getKeyFallback(payload);
  },
  /**
   * Browser-mode `local_llm_status`: there is no Ollama on the machine running
   * the browser, so the honest answer is "not running" rather than an error.
   */
  local_llm_status: () => ({
    running: false,
    models: [],
    endpoint: 'http://127.0.0.1:11434',
  }),
  /**
   * Browser-mode `local_llm_complete`: the renderer cannot reach Ollama, so the
   * fixture reports the reason instead of inventing a brief.
   */
  local_llm_complete: (payload) => ({
    status: 'unavailable',
    reason: 'unsupported',
    message: 'Local models need the desktop app with Ollama running on this machine.',
    model: fixtureLocalModel(payload),
  }),
  /**
   * Browser-mode `local_runtime_state` / `local_runtime_cancel`: no worker runs
   * in the browser, so the honest answer is the initial idle state.
   */
  local_runtime_state: () => ({ phase: 'idle', completed: 0, total: 0, archiveBytes: 0 }),
  local_runtime_cancel: () => ({ phase: 'idle', completed: 0, total: 0, archiveBytes: 0 }),
  /**
   * Browser-mode `local_runtime_install`: the renderer cannot download or run
   * the runtime, so it reports the reason instead of pretending to install.
   */
  local_runtime_install: () => ({
    phase: 'failed',
    completed: 0,
    total: 0,
    archiveBytes: 0,
    message: 'Local models need the desktop app.',
  }),
  /**
   * Browser-mode local service: there is no Ollama and no managed runtime, so
   * every call reports the honest "not installed" status.
   */
  local_service_status: () => notInstalledLocalService(),
  local_service_start: () => notInstalledLocalService(),
  local_service_stop: () => notInstalledLocalService(),
  /**
   * Browser-mode model pull: no worker runs here, so the state is idle until a
   * pull is attempted, and the attempt reports why it cannot succeed.
   */
  local_model_state: () => ({ phase: 'idle', model: '', completed: 0, total: 0 }),
  local_model_cancel: () => ({ phase: 'idle', model: '', completed: 0, total: 0 }),
  local_model_pull: (payload) => ({
    phase: 'failed',
    model: fixturePullModel(payload),
    completed: 0,
    total: 0,
    message: 'Local models need the desktop app.',
  }),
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
