/**
 * The top-bar model menu's list of usable models (TASKS M2-19).
 *
 * Pure and synchronous: the caller supplies what this machine can actually run
 * (keys that are stored, local tags the server lists, the OpenCode Go base URL)
 * and the pair settings hold now. No React and no I/O.
 *
 * Order is fixed: installed local tags first, then hosted providers in registry
 * order, then Mock. The current pair always has an entry, even when the key was
 * removed since it was saved, so the checkmark stays visible; that entry is
 * appended to its provider's group when the group exists, otherwise the
 * current provider gets its own group at the top.
 */

import { modelPriceFor } from '../../lib/brief/pricing';
import type { ProviderId } from '../../services/llm/provider';
import { PROVIDERS } from '../../services/llm/registry';
import { shortProviderLabel } from '../reader/briefAckModel';

export interface CatalogEntry {
  provider: ProviderId;
  model: string;
  label: string;
  note: string;
  current: boolean;
}

export interface CatalogGroup {
  provider: ProviderId;
  label: string;
  entries: CatalogEntry[];
}

export interface CatalogInput {
  /** Providers that reported a stored key. */
  keyed: readonly ProviderId[];
  /** Local tags the running server lists; [] when none or not desktop. */
  localModels: readonly string[];
  /**
   * True when the user has chosen Local (Ollama) in settings. With no installed
   * tags the menu still offers the registry default, marked not installed, so a
   * machine without a pulled model can reach the setup instead of losing the
   * choice entirely.
   */
  localConfigured: boolean;
  /** OpenCode Go cannot run without a base URL. */
  opencodeBaseUrl: string;
  /** What settings hold now; `model` resolved to the provider default when empty. */
  current: { provider: ProviderId; model: string };
}

const LOCAL_PROVIDER: ProviderId = 'ollama';
const MOCK_PROVIDER: ProviderId = 'mock';

/** Registry metadata is the one source of the local default model id. */
const LOCAL_METADATA = PROVIDERS.find((metadata) => metadata.id === LOCAL_PROVIDER);

/** The heading for a provider's group, shortened the way the pill shortens it. */
function groupLabelFor(provider: ProviderId): string {
  if (provider === LOCAL_PROVIDER) return 'Local (Ollama)';
  if (provider === MOCK_PROVIDER) return 'Mock (offline fixtures)';
  return shortProviderLabel(provider);
}

/**
 * One rate as dollars: an integer prints bare (`3`), anything else prints two
 * decimals (`0.1` → `0.10`, `1.25` → `1.25`).
 */
function formatRate(usd: number): string {
  return Number.isInteger(usd) ? String(usd) : usd.toFixed(2);
}

/**
 * `$3 / $15 per 1M` from the list price table, or the honest fallback.
 * Exported so the fallback for an unlisted id stays covered by a unit test;
 * the registry's current models are all priced.
 */
export function priceNoteFor(model: string): string {
  const price = modelPriceFor(model);
  if (price === null) return 'no price listed';
  return `$${formatRate(price.inputPerMillionUsd)} / $${formatRate(price.outputPerMillionUsd)} per 1M`;
}

/** The note for a model the provider can run right now. */
function availableNote(provider: ProviderId, model: string): string {
  if (provider === 'opencode') return 'subscription';
  if (provider === MOCK_PROVIDER) return 'offline';
  if (provider === LOCAL_PROVIDER) return 'installed';
  return priceNoteFor(model);
}

/**
 * The note for the current pair when the menu cannot otherwise offer it: the
 * tag is missing for Ollama, and a hosted model is unavailable (its key was
 * removed or its provider is unconfigured).
 */
function missingNote(provider: ProviderId): string {
  if (provider === LOCAL_PROVIDER) return 'not installed';
  return 'unavailable';
}

/** Trimmed ids in order, with blanks and duplicates dropped. */
function cleanModels(models: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of models) {
    const model = raw.trim();
    if (model.length === 0 || seen.has(model)) continue;
    seen.add(model);
    result.push(model);
  }
  return result;
}

function pairKey(provider: ProviderId, model: string): string {
  return `${provider}\u0000${model}`;
}

/** Every model the user can choose right now, grouped for the menu. */
export function modelCatalog(input: CatalogInput): CatalogGroup[] {
  const keyed = new Set(input.keyed);
  const currentProvider = input.current.provider;
  const currentModel = input.current.model.trim();
  const offered = new Set<string>();
  const groups: CatalogGroup[] = [];

  const entryFor = (provider: ProviderId, model: string, note: string): CatalogEntry => ({
    provider,
    model,
    label: model,
    note,
    current: provider === currentProvider && model === currentModel,
  });

  const localModels = cleanModels(input.localModels);
  if (localModels.length > 0) {
    const entries: CatalogEntry[] = [];
    for (const model of localModels) {
      if (offered.has(pairKey(LOCAL_PROVIDER, model))) continue;
      offered.add(pairKey(LOCAL_PROVIDER, model));
      entries.push(entryFor(LOCAL_PROVIDER, model, availableNote(LOCAL_PROVIDER, model)));
    }
    groups.push({ provider: LOCAL_PROVIDER, label: groupLabelFor(LOCAL_PROVIDER), entries });
  } else if (input.localConfigured && LOCAL_METADATA !== undefined) {
    // Nothing pulled yet, but Local is the configured provider: offer the
    // registry default so the menu keeps the choice and says how to finish it.
    const model = LOCAL_METADATA.defaultModel.trim();
    if (model.length > 0) {
      offered.add(pairKey(LOCAL_PROVIDER, model));
      groups.push({
        provider: LOCAL_PROVIDER,
        label: groupLabelFor(LOCAL_PROVIDER),
        entries: [entryFor(LOCAL_PROVIDER, model, missingNote(LOCAL_PROVIDER))],
      });
    }
  }

  for (const metadata of PROVIDERS) {
    if (!metadata.needsKey) continue;
    if (!keyed.has(metadata.id)) continue;
    if (metadata.id === 'opencode' && input.opencodeBaseUrl.trim().length === 0) continue;

    const entries: CatalogEntry[] = [];
    for (const model of cleanModels(metadata.models)) {
      if (offered.has(pairKey(metadata.id, model))) continue;
      offered.add(pairKey(metadata.id, model));
      entries.push(entryFor(metadata.id, model, availableNote(metadata.id, model)));
    }
    if (entries.length > 0) {
      groups.push({ provider: metadata.id, label: groupLabelFor(metadata.id), entries });
    }
  }

  // Mock is always offered and always last; it runs with no key and no server.
  const mockEntries: CatalogEntry[] = [entryFor(MOCK_PROVIDER, 'mock', 'offline')];
  offered.add(pairKey(MOCK_PROVIDER, 'mock'));
  groups.push({
    provider: MOCK_PROVIDER,
    label: groupLabelFor(MOCK_PROVIDER),
    entries: mockEntries,
  });

  if (currentModel.length > 0 && !offered.has(pairKey(currentProvider, currentModel))) {
    const existing = groups.find((group) => group.provider === currentProvider);
    if (existing !== undefined) {
      existing.entries.push(entryFor(currentProvider, currentModel, missingNote(currentProvider)));
    } else {
      groups.unshift({
        provider: currentProvider,
        label: `${groupLabelFor(currentProvider)} (current)`,
        entries: [entryFor(currentProvider, currentModel, missingNote(currentProvider))],
      });
    }
  }

  return groups;
}

/** Total entries across groups, so the menu can tell "only Mock" from a choice. */
export function catalogEntryCount(groups: readonly CatalogGroup[]): number {
  return groups.reduce((total, group) => total + group.entries.length, 0);
}
