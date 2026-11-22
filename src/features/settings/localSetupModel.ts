/**
 * The setup stage of the Settings "Local model (Ollama)" card.
 *
 * Pure and synchronous so the card stays a thin renderer and the ordering rules
 * are testable without React or IPC. Three independent reads feed it: the
 * runtime install (`local_runtime_*`), the service (`local_service_*`) and the
 * model pull (`local_model_*`). The card polls them while work is in flight.
 *
 * Order of precedence:
 * 1. A browser cannot run a local server, whatever the fixtures say.
 * 2. Nothing is known until both the runtime and service reads have answered.
 * 3. A service that answers (`external` or `managed`) wins over the runtime: an
 *    Ollama the user installed must not be blocked by a failed runtime.
 * 4. Only `notInstalled` falls through to the runtime's own phase.
 */

import { errorLike, messageFor } from '../../lib/errors';
import type {
  LocalModelState,
  LocalRuntimeState,
  LocalServiceMode,
  LocalServiceStatus,
} from '../../services/contracts';

/** A service that answers; `notInstalled` is the absence of one. */
type RunningServiceMode = Exclude<LocalServiceMode, 'notInstalled'>;

/** One stage of the local-model setup, discriminated by `stage`. */
export type LocalSetupStage =
  | { stage: 'loading' }
  | { stage: 'unsupported' }
  | { stage: 'install-runtime' }
  | {
      stage: 'installing-runtime';
      phase: 'downloading' | 'extracting';
      completed: number;
      total: number;
    }
  | { stage: 'start-service' }
  | { stage: 'pull-model'; model: string }
  | { stage: 'pulling-model'; model: string; completed: number; total: number }
  | {
      stage: 'ready';
      mode: RunningServiceMode;
      endpoint: string;
      model: string;
      version?: string;
    }
  | { stage: 'failed'; message: string }
  | { stage: 'cancelled' };

/** Everything the card has read so far; null means "not answered yet". */
export interface LocalSetupStageInput {
  /** True outside the Tauri webview. */
  browser: boolean;
  runtime: LocalRuntimeState | null;
  service: LocalServiceStatus | null;
  modelState: LocalModelState | null;
  /** The model tag the next run would call. */
  model: string;
}

const RUNTIME_FAILURE_FALLBACK = 'The local model runtime could not be set up. Try again.';
const MODEL_FAILURE_FALLBACK = 'The model could not be downloaded. Try again.';

/**
 * Approximate decimal download sizes for the models Settings offers. These are
 * estimates for the copy, not manifest data; an unknown tag reports null so the
 * card can leave the size out instead of guessing.
 */
const MODEL_DOWNLOAD_BYTES: Readonly<Record<string, number>> = {
  'qwen3:4b': 2_500_000_000,
  'qwen3:8b': 5_200_000_000,
  'gemma3:4b': 3_300_000_000,
  'llama3.2:3b': 2_000_000_000,
};

/** The approximate model download in bytes, or null for a tag it does not know. */
export function approxModelDownloadBytes(model: string): number | null {
  const tag = model.trim();
  if (tag.length === 0) return null;
  return MODEL_DOWNLOAD_BYTES[tag] ?? null;
}

/**
 * Windows x64 archive size, used only when the shell reports 0/unknown for the
 * current platform, so the confirmation copy never says "0 MB".
 */
export const RUNTIME_ARCHIVE_FALLBACK_BYTES = 1_618_522_644;

/** The runtime archive to quote for `runtime`, falling back when it is unknown. */
export function archiveBytesFor(runtime: LocalRuntimeState | null): number {
  const archiveBytes = runtime?.archiveBytes ?? 0;
  return archiveBytes > 0 ? archiveBytes : RUNTIME_ARCHIVE_FALLBACK_BYTES;
}

/** Working room while unpacking the runtime and pulling a model. */
export const SETUP_SPARE_BYTES = 2_000_000_000;

/** `1.6 GB` / `480 MB`, decimal units to match the download sizes Rust reports. */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 MB';
  const gigabytes = bytes / 1_000_000_000;
  if (gigabytes >= 1) return `${gigabytes.toFixed(1)} GB`;
  return `${Math.max(1, Math.round(bytes / 1_000_000))} MB`;
}

/**
 * A whole-GB disk recommendation for setting up a local model: the pinned
 * runtime archive for this platform (or the Windows fallback when it is
 * unknown), the model download and some working room, rounded up. This is
 * advice for the copy, not a measurement of free space.
 */
export function approxSetupDiskGb(model: string, archiveBytes: number): number | null {
  const modelBytes = approxModelDownloadBytes(model);
  if (modelBytes === null) return null;
  const runtimeBytes = archiveBytes > 0 ? archiveBytes : RUNTIME_ARCHIVE_FALLBACK_BYTES;
  return Math.ceil((runtimeBytes + modelBytes + SETUP_SPARE_BYTES) / 1_000_000_000);
}

/** The ready stage, carrying a service that is known to exist. */
function readyStage(
  mode: RunningServiceMode,
  service: LocalServiceStatus,
  model: string,
): LocalSetupStage {
  return {
    stage: 'ready',
    mode,
    endpoint: service.endpoint,
    model,
    // `version` is optional under exactOptionalPropertyTypes; spread only when present.
    ...(service.version !== undefined ? { version: service.version } : {}),
  };
}

/** Which stage the card should show from the three reads. */
export function localSetupStage(input: LocalSetupStageInput): LocalSetupStage {
  if (input.browser) return { stage: 'unsupported' };

  const { runtime, service, modelState, model } = input;
  if (runtime === null || service === null) return { stage: 'loading' };

  // A server that answers wins over the runtime, including a failed runtime.
  if (service.mode !== 'notInstalled') {
    // A pull for another tag says nothing about this model.
    const active = modelState !== null && modelState.model === model ? modelState : null;
    if (active !== null) {
      switch (active.phase) {
        case 'pulling':
          return {
            stage: 'pulling-model',
            model,
            completed: active.completed,
            total: active.total,
          };
        case 'failed':
          return { stage: 'failed', message: active.message ?? MODEL_FAILURE_FALLBACK };
        case 'ready':
          return readyStage(service.mode, service, model);
        case 'idle':
          break;
      }
    }

    if (service.models.includes(model)) return readyStage(service.mode, service, model);
    return { stage: 'pull-model', model };
  }

  switch (runtime.phase) {
    case 'failed':
      return { stage: 'failed', message: runtime.message ?? RUNTIME_FAILURE_FALLBACK };
    case 'cancelled':
      return { stage: 'cancelled' };
    case 'downloading':
    case 'extracting':
      return {
        stage: 'installing-runtime',
        phase: runtime.phase,
        completed: runtime.completed,
        total: runtime.total,
      };
    case 'ready':
      return { stage: 'start-service' };
    case 'idle':
      return { stage: 'install-runtime' };
  }
}

/**
 * A whole percentage of `completed`/`total`, clamped to 0..100. Zero, negative,
 * non-finite or overrun byte counts report 0/100 instead of a broken bar.
 */
export function progressPercent(completed: number, total: number): number {
  if (!Number.isFinite(completed) || !Number.isFinite(total)) return 0;
  if (total <= 0 || completed <= 0) return 0;
  return Math.min(100, Math.round((completed / total) * 100));
}

/**
 * The sentence to show for a failed setup command.
 *
 * `messageFor` deliberately drops an error's `message`; that rule exists for
 * upstream bodies. The local setup commands answer with app-authored, user-safe
 * sentences (checksum, unpack, start, pull), so prefer a non-empty message and
 * fall back to the coded sentence when there is none.
 */
export function setupErrorMessage(failure: unknown): string {
  const message = errorLike(failure).message?.trim() ?? '';
  return message.length > 0 ? message : messageFor(failure);
}
