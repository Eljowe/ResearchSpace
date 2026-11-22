/**
 * Local runtime download: the portable Ollama install behind local models.
 *
 * Desktop: `local_runtime_*` in `src-tauri/src/commands/local_runtime.rs` reads
 * and drives a process-wide state; the download itself (about 1.6 GB, verified
 * by size and SHA-256, then unpacked) runs in `src-tauri/src/local_runtime`.
 * The commands take no arguments: Rust resolves the app's local data directory.
 *
 * `installLocalRuntime` starts the worker and returns immediately. Progress is
 * not pushed to the renderer, so the caller polls `getLocalRuntimeState`; this
 * module owns no timer, because the setup UI decides the cadence and stops when
 * the screen is left.
 *
 * The service and model-pull calls below follow the same rule. Starting the
 * local service and pulling a model both return the current `LocalServiceStatus`
 * or `LocalModelState` at once, and the caller polls the matching getter. This
 * module never polls on its own.
 *
 * Browser: there is no downloader or local server behind the renderer;
 * `ipcRegistry` answers with honest "not installed" fixtures and a `failed`
 * pull saying the desktop app is needed.
 */

import {
  IpcError,
  localModelPullPayloadSchema,
  type LocalModelPullPayload,
  type LocalModelState,
  type LocalRuntimeState,
  type LocalServiceStatus,
} from './contracts';
import { invoke } from './ipc';

/** Reads the current phase and progress. Never starts an install. */
export function getLocalRuntimeState(): Promise<LocalRuntimeState> {
  return invoke<LocalRuntimeState>('local_runtime_state');
}

/**
 * Starts the download and returns the state at the moment it began, normally
 * `downloading`; it never waits for the install to finish. Poll
 * `getLocalRuntimeState` until the phase is `ready`, `failed`, or `cancelled`.
 */
export function installLocalRuntime(): Promise<LocalRuntimeState> {
  return invoke<LocalRuntimeState>('local_runtime_install');
}

/** Asks the worker to stop; an install that already finished stays `ready`. */
export function cancelLocalRuntime(): Promise<LocalRuntimeState> {
  return invoke<LocalRuntimeState>('local_runtime_cancel');
}

/** Reads the current local service mode, endpoint and model list. */
export function getLocalServiceStatus(): Promise<LocalServiceStatus> {
  return invoke<LocalServiceStatus>('local_service_status');
}

/** Starts the local server when it is installed; returns the current status. */
export function startLocalService(): Promise<LocalServiceStatus> {
  return invoke<LocalServiceStatus>('local_service_start');
}

/** Stops the local server; the status it returns reports `running: false`. */
export function stopLocalService(): Promise<LocalServiceStatus> {
  return invoke<LocalServiceStatus>('local_service_stop');
}

/** Reads the current model-pull phase and progress. Never starts a pull. */
export function getLocalModelState(): Promise<LocalModelState> {
  return invoke<LocalModelState>('local_model_state');
}

function parsePullPayload(model: string): LocalModelPullPayload {
  const parsed = localModelPullPayloadSchema.safeParse({ model });
  if (parsed.success) return parsed.data;

  throw new IpcError({
    code: 'E_VALIDATION',
    message: 'The model tag is not valid.',
    details: {
      issues: parsed.error.issues.map((issue) => ({
        path: issue.path.join('.'),
        code: issue.code,
      })),
    },
  });
}

/**
 * Starts pulling a model and returns the state at the moment it began, normally
 * `pulling`; it never waits for the download to finish. The caller polls
 * `getLocalModelState` until the phase is `ready`, `failed`, or `cancelled`.
 *
 * @throws {IpcError} `E_VALIDATION` before sending when the tag is malformed.
 */
export async function pullLocalModel(model: string): Promise<LocalModelState> {
  const payload = parsePullPayload(model);
  return invoke<LocalModelState>('local_model_pull', payload);
}

/** Asks the worker to stop; the returned state is `cancelled` or `ready`. */
export function cancelLocalModelPull(): Promise<LocalModelState> {
  return invoke<LocalModelState>('local_model_cancel');
}
