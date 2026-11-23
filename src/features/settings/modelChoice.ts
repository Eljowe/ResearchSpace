/**
 * The model field's `<select>` choices, and the payload a top-bar model choice
 * saves.
 *
 * Pure and synchronous: Settings turns provider metadata plus the local
 * server's installed tags into options, and decides whether the field shows a
 * known model or the "Custom model id…" entry. No React and no I/O.
 */

import type { LlmSettings, LlmSettingsSetPayload } from '../../services/contracts';
import type { ProviderId } from '../../services/llm/provider';
import { formatBytes } from './localSetupModel';

/** Sentinel `<select>` value of the "Custom model id…" entry. */
export const CUSTOM_MODEL_VALUE = '__custom_model__';

export interface ModelOption {
  id: string;
  label: string;
}

export interface ModelOptionInput {
  /** Known ids in preference order; the provider default is the first. */
  models: readonly string[];
  /** The provider default, used when `models` is empty. */
  defaultModel: string;
  /** True for Local (Ollama): ids get an "installed" / download-size suffix. */
  local: boolean;
  /** Tags the local server reports; ignored unless `local`. */
  installed?: readonly string[];
  /** Approximate download bytes for a local tag, or null when unknown. */
  sizeFor?: (model: string) => number | null;
  /** False hides the custom entry (a provider whose model id is fixed). */
  allowCustom: boolean;
}

/** The trimmed id, or null for an empty or whitespace-only entry. */
function cleanId(id: string): string | null {
  const trimmed = id.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** Appends an option unless its id is already present, ignoring case. */
function addOption(options: ModelOption[], seen: Set<string>, id: string, label: string): void {
  const key = id.toLowerCase();
  if (seen.has(key)) return;
  seen.add(key);
  options.push({ id, label });
}

/** The choices for a model field, with the custom entry last when allowed. */
export function modelOptions(input: ModelOptionInput): ModelOption[] {
  const baseModels = input.models.length > 0 ? input.models : [input.defaultModel];
  const options: ModelOption[] = [];
  const seen = new Set<string>();

  if (input.local) {
    // Installed tags win over the known list, including a case-only difference.
    for (const tag of input.installed ?? []) {
      const id = cleanId(tag);
      if (id !== null) addOption(options, seen, id, `${id} — installed`);
    }
    for (const model of baseModels) {
      const id = cleanId(model);
      if (id === null) continue;
      const size = input.sizeFor?.(id) ?? null;
      addOption(options, seen, id, size === null ? id : `${id} — about ${formatBytes(size)}`);
    }
  } else {
    for (const model of baseModels) {
      const id = cleanId(model);
      if (id !== null) addOption(options, seen, id, id);
    }
    // `(default)` only distinguishes a choice among several, on the first entry.
    const first = options[0];
    if (options.length > 1 && first !== undefined) {
      options[0] = { id: first.id, label: `${first.id} (default)` };
    }
  }

  if (input.allowCustom) {
    options.push({ id: CUSTOM_MODEL_VALUE, label: 'Custom model id…' });
  }
  return options;
}

export interface ModelFieldState {
  selectValue: string;
  custom: boolean;
}

/** Which select value and custom-field visibility the model field shows. */
export function modelFieldState(input: {
  model: string;
  options: readonly ModelOption[];
  customMode: boolean;
  allowCustom: boolean;
}): ModelFieldState {
  if (input.allowCustom && input.customMode) {
    return { selectValue: CUSTOM_MODEL_VALUE, custom: true };
  }

  const model = input.model.trim();
  const firstId = input.options[0]?.id ?? '';

  if (model.length === 0) return { selectValue: firstId, custom: false };

  // The sentinel is a select value, never a stored model id.
  const known = input.options.some(
    (option) => option.id === model && option.id !== CUSTOM_MODEL_VALUE,
  );
  if (known) return { selectValue: model, custom: false };

  if (input.allowCustom) return { selectValue: CUSTOM_MODEL_VALUE, custom: true };
  return { selectValue: firstId, custom: false };
}

/** A menu choice: the pair the top bar switches to. */
export interface ModelSwitchTarget {
  provider: ProviderId;
  model: string;
}

/**
 * What saving a menu choice would write, or why it must not.
 *
 * `'settings-unavailable'` means the shell has not handed over `LlmSettings`
 * yet. The base URL and the monthly budget belong to the user's configuration,
 * not to the choice, so defaulting them (`?? ''`, `?? 0`) would silently reset
 * a configured budget to zero; the caller refuses and asks for a retry instead.
 */
export type ModelSwitchPlan =
  { ok: true; payload: LlmSettingsSetPayload } | { ok: false; reason: 'settings-unavailable' };

/** The save payload for a menu choice, or a refusal when settings have not loaded. */
export function modelSwitchPlan(
  target: ModelSwitchTarget,
  current: Pick<LlmSettings, 'baseUrl' | 'monthlyBudgetUsd'> | null,
): ModelSwitchPlan {
  if (current === null) return { ok: false, reason: 'settings-unavailable' };

  return {
    ok: true,
    payload: {
      provider: target.provider,
      model: target.model,
      baseUrl: current.baseUrl ?? '',
      monthlyBudgetUsd: current.monthlyBudgetUsd,
    },
  };
}
