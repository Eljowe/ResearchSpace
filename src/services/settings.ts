/**
 * LLM settings and provider-key persistence.
 *
 * Desktop: `llm_settings_get`/`llm_settings_set` read and write the four
 * preference rows in SQLite, and the key commands talk to the OS keychain. A
 * plain browser has neither, so the fallbacks keep the screen usable:
 * settings live in memory for the session and keys in a plain in-memory map
 * (never localStorage, never the database).
 *
 * Key status is `{ present, lastFour }`. `getKey` is the one reader of the
 * secret itself: the brief generator awaits it at click time and hands it to an
 * in-memory provider instance. It is never persisted in settings, rendered,
 * logged, or put into an error.
 */

import {
  IpcError,
  LLM_KEY_MAX_LENGTH,
  llmKeyProviderIdSchema,
  llmKeyProviderPayloadSchema,
  llmKeySetPayloadSchema,
  llmSettingsSetPayloadSchema,
  type LlmKeyGetResult,
  type LlmKeyStatus,
  type LlmSettings,
  type LlmSettingsSetPayload,
} from './contracts';
import { invoke, isTauriRuntime } from './ipc';
import { MISSING_KEY_MESSAGE } from './llm/selection';
import { PROMPT_VERSION } from './llm/prompts';
import type { ProviderId } from './llm/provider';

/** Defaults for a fresh install; matches `db/settings.rs`. */
export const DEFAULT_LLM_SETTINGS: Readonly<LlmSettings> = Object.freeze({
  provider: 'mock',
  model: '',
  baseUrl: '',
  monthlyBudgetUsd: 0,
  promptVersion: PROMPT_VERSION,
});

let browserSettings: LlmSettings = { ...DEFAULT_LLM_SETTINGS };
const browserKeys = new Map<ProviderId, string>();

type LlmSettingsListener = (settings: LlmSettings) => void;
const llmSettingsListeners = new Set<LlmSettingsListener>();

/**
 * Notifies on every successful save so the topbar chip can follow Settings
 * without a reload. Listeners receive a copy and cannot break the save.
 */
export function subscribeLlmSettings(listener: LlmSettingsListener): () => void {
  llmSettingsListeners.add(listener);
  return () => {
    llmSettingsListeners.delete(listener);
  };
}

function notifyLlmSettings(settings: LlmSettings): void {
  for (const listener of [...llmSettingsListeners]) {
    try {
      listener({ ...settings });
    } catch {
      // A subscriber is a display concern; the save has already succeeded.
    }
  }
}

/** Resets the browser fallback state; tests call this between cases. */
export function resetBrowserLlmSettings(): void {
  browserSettings = { ...DEFAULT_LLM_SETTINGS };
  browserKeys.clear();
}

function validationError(
  message: string,
  issues: readonly { path: PropertyKey[]; code: string }[],
): IpcError {
  return new IpcError({
    code: 'E_VALIDATION',
    message,
    details: {
      issues: issues.map((issue) => ({ path: issue.path.join('.'), code: issue.code })),
    },
  });
}

function parseOrThrow<T>(
  result:
    | { success: true; data: T }
    | { success: false; error: { issues: readonly { path: PropertyKey[]; code: string }[] } },
  message: string,
): T {
  if (result.success) return result.data;
  throw validationError(message, result.error.issues);
}

/** Reads the stored LLM settings. */
export async function getLlmSettings(): Promise<LlmSettings> {
  if (isTauriRuntime()) {
    return invoke<LlmSettings>('llm_settings_get');
  }
  return { ...browserSettings };
}

/**
 * Validates and saves the LLM settings.
 *
 * @throws {IpcError} `E_VALIDATION` before sending, or the command's own error.
 */
export async function saveLlmSettings(input: LlmSettingsSetPayload): Promise<LlmSettings> {
  const payload = parseOrThrow(
    llmSettingsSetPayloadSchema.safeParse(input),
    'The settings are not valid.',
  );

  if (isTauriRuntime()) {
    const saved = await invoke<LlmSettings>('llm_settings_set', payload);
    notifyLlmSettings(saved);
    return saved;
  }

  browserSettings = { ...DEFAULT_LLM_SETTINGS, ...payload, promptVersion: PROMPT_VERSION };
  notifyLlmSettings(browserSettings);
  return { ...browserSettings };
}

function parseKeyProvider(provider: ProviderId): ProviderId {
  return parseOrThrow(
    llmKeyProviderIdSchema.safeParse(provider),
    'The mock provider has no API key; choose a network provider.',
  );
}

function lastFour(key: string): string {
  return Array.from(key).slice(-4).join('');
}

function browserKeyStatus(provider: ProviderId): LlmKeyStatus {
  const key = browserKeys.get(provider);
  return key === undefined
    ? { present: false, lastFour: null }
    : { present: true, lastFour: lastFour(key) };
}

/** Reports whether a key is stored and its last four characters. */
export async function getKeyStatus(provider: ProviderId): Promise<LlmKeyStatus> {
  const validProvider = parseKeyProvider(provider);

  if (isTauriRuntime()) {
    const payload = { provider: validProvider };
    return invoke<LlmKeyStatus>('llm_key_status', payload);
  }

  return browserKeyStatus(validProvider);
}

/** Shortest key the shape check accepts; real keys are longer. */
export const API_KEY_MIN_LENGTH = 20;

export type ApiKeyCheck = { ok: true; key: string } | { ok: false; message: string };

/**
 * Shape check for a pasted provider key.
 *
 * The endpoint is OpenAI-compatible, so no provider prefix is required. The
 * check only rejects what is certainly not a key: blank input, embedded
 * whitespace, and a value too short to be one. Surrounding whitespace from a
 * paste is trimmed and the trimmed value is what gets stored.
 */
export function validateApiKey(value: string): ApiKeyCheck {
  const key = value.trim();

  if (key.length === 0) {
    return { ok: false, message: 'Enter an API key to save.' };
  }
  if (/\s/.test(key)) {
    return { ok: false, message: 'The API key must not contain whitespace.' };
  }
  if (key.length < API_KEY_MIN_LENGTH) {
    return {
      ok: false,
      message: `The API key looks too short. Paste the full key (at least ${API_KEY_MIN_LENGTH} characters).`,
    };
  }
  if (key.length > LLM_KEY_MAX_LENGTH) {
    return {
      ok: false,
      message: `The API key is too long (at most ${LLM_KEY_MAX_LENGTH} characters).`,
    };
  }

  return { ok: true, key };
}

/**
 * Stores a key and returns its presence status.
 *
 * @throws {IpcError} `E_VALIDATION` for a non-key provider or a key that fails
 * the shape check in `validateApiKey`.
 */
export async function saveKey(provider: ProviderId, key: string): Promise<LlmKeyStatus> {
  const validProvider = parseKeyProvider(provider);
  const checked = validateApiKey(key);
  if (!checked.ok) {
    throw new IpcError({ code: 'E_VALIDATION', message: checked.message });
  }

  const payload = parseOrThrow(
    llmKeySetPayloadSchema.safeParse({ provider: validProvider, key: checked.key }),
    'Enter an API key to save.',
  );

  if (isTauriRuntime()) {
    return invoke<LlmKeyStatus>('llm_key_set', payload);
  }

  browserKeys.set(validProvider, payload.key);
  return browserKeyStatus(validProvider);
}

/** Removes a stored key; deleting an absent key is a no-op. */
export async function deleteKey(provider: ProviderId): Promise<LlmKeyStatus> {
  const validProvider = parseKeyProvider(provider);
  const payload = parseOrThrow(
    llmKeyProviderPayloadSchema.safeParse({ provider: validProvider }),
    'The provider is not valid.',
  );

  if (isTauriRuntime()) {
    return invoke<LlmKeyStatus>('llm_key_delete', payload);
  }

  browserKeys.delete(validProvider);
  return browserKeyStatus(validProvider);
}

/**
 * Browser-mode `llm_key_get` fixture, also used by the service's browser path.
 * Delegates to the session map and reports the same typed `E_NOT_FOUND` as the
 * desktop command when no key is stored.
 */
export async function getKeyFallback(payload: unknown): Promise<LlmKeyGetResult> {
  const { provider } = parseOrThrow(
    llmKeyProviderPayloadSchema.safeParse(payload),
    'The provider is not valid.',
  );

  const key = browserKeys.get(provider);
  if (key === undefined) {
    throw new IpcError({ code: 'E_NOT_FOUND', message: MISSING_KEY_MESSAGE });
  }
  return { key };
}

/**
 * Reads the stored key for a generation call.
 *
 * @throws {IpcError} `E_VALIDATION` for the mock provider, or `E_NOT_FOUND` when
 * no key is stored (the message names Settings).
 */
export async function getKey(provider: ProviderId): Promise<string> {
  const validProvider = parseKeyProvider(provider);

  if (isTauriRuntime()) {
    const payload = parseOrThrow(
      llmKeyProviderPayloadSchema.safeParse({ provider: validProvider }),
      'The provider is not valid.',
    );
    const result = await invoke<LlmKeyGetResult>('llm_key_get', payload);
    return result.key;
  }

  const result = await getKeyFallback({ provider: validProvider });
  return result.key;
}

/* --------------------------------------------------------- project settings */

/**
 * Settings key for the active project (UX section 3.1). The `settings` table is
 * key/value, but its only typed command today is `llm_settings_get/set`, so the
 * active project rides the same renderer-side settings store as the theme:
 * `localStorage` in the webview (and browser), a module value where storage is
 * unavailable. The key is the documented `projects.activeId`.
 */
export const PROJECT_ACTIVE_ID_KEY = 'projects.activeId';

let browserActiveProjectId: string | null = null;

/** Resets the in-memory fallback; tests call this between cases. */
export function resetBrowserActiveProject(): void {
  browserActiveProjectId = null;
  try {
    window.localStorage.removeItem(PROJECT_ACTIVE_ID_KEY);
  } catch {
    // No storage in this environment; the module value is already cleared.
  }
}

function readStoredActiveProject(): string | null {
  try {
    const stored = window.localStorage.getItem(PROJECT_ACTIVE_ID_KEY);
    return stored !== null && stored.trim().length > 0 ? stored : null;
  } catch {
    return browserActiveProjectId;
  }
}

/** Reads the persisted active project id; null means "All projects". */
export function readActiveProject(): string | null {
  return readStoredActiveProject();
}

/** Persists the active project id; null is "All projects". */
export function writeActiveProject(id: string | null): void {
  const value = id !== null && id.trim().length > 0 ? id : null;
  browserActiveProjectId = value;

  try {
    if (value === null) window.localStorage.removeItem(PROJECT_ACTIVE_ID_KEY);
    else window.localStorage.setItem(PROJECT_ACTIVE_ID_KEY, value);
  } catch {
    // Storage is optional; the module value keeps the session consistent.
  }
}
