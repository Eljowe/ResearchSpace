/**
 * Comparing the Providers form with the stored LLM settings.
 *
 * The Settings screen stays mounted while the top-bar model menu saves a new
 * provider and model. This module answers two questions without React or I/O:
 * does the form still match what is stored (so an external change can be
 * adopted), and does the provider/model/base URL it shows match the saved pair
 * (so `Test connection`, which tests the stored settings, is meaningful).
 */

import type { LlmSettings } from '../../services/contracts';
import type { ProviderId } from '../../services/llm/provider';

export interface LlmSettingsDraft {
  provider: ProviderId;
  model: string;
  baseUrl: string;
  /** Raw budget field text; an empty field means 0. */
  budget: string;
}

/** Which fields the connection test resolves: the budget plays no part. */
export type ConnectionDraft = Pick<LlmSettingsDraft, 'provider' | 'model' | 'baseUrl'>;

/** The form state equivalent of stored settings. */
export function draftFromSettings(settings: LlmSettings): LlmSettingsDraft {
  return {
    provider: settings.provider,
    model: settings.model,
    baseUrl: settings.baseUrl ?? '',
    budget: String(settings.monthlyBudgetUsd),
  };
}

/** The stored budget a raw field value stands for; null when it is not a number. */
function budgetValue(text: string): number | null {
  const trimmed = text.trim();
  if (trimmed.length === 0) return 0;
  const value = Number(trimmed);
  return Number.isFinite(value) ? value : null;
}

/**
 * True when the form carries edits the stored settings do not have. Provider,
 * model and base URL compare trimmed, because saving trims them.
 */
export function isDraftDirty(draft: LlmSettingsDraft, saved: LlmSettings): boolean {
  if (draft.provider !== saved.provider) return true;
  if (draft.model.trim() !== saved.model) return true;
  if (draft.baseUrl.trim() !== (saved.baseUrl ?? '')) return true;
  const budget = budgetValue(draft.budget);
  return budget === null || budget !== saved.monthlyBudgetUsd;
}

/**
 * True when `Test connection` would test the pair the form shows. A budget edit
 * does not make the test stale; a provider, model or base URL edit does.
 */
export function draftMatchesSavedConnection(draft: ConnectionDraft, saved: LlmSettings): boolean {
  return (
    draft.provider === saved.provider &&
    draft.model.trim() === saved.model &&
    draft.baseUrl.trim() === (saved.baseUrl ?? '')
  );
}
