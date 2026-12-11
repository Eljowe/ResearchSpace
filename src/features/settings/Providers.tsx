import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type FormEvent,
  type JSX,
  type KeyboardEvent,
} from 'react';
import {
  ExternalLinkIcon,
  EyeIcon,
  EyeOffIcon,
  KeyIcon,
  ProviderLogo,
} from '../../components/Icons';
import { estimateMonthlySpend, formatBudgetUsd } from '../../lib/brief/budget';
import { PRICING_AS_OF, modelPriceFor, providerBillingFor } from '../../lib/brief/pricing';
import {
  IpcError,
  KEY_PROVIDER_IDS,
  type LlmKeyStatus,
  type LlmSettings,
  type MonthUsage,
} from '../../services/contracts';
import { PROVIDERS, type ProviderMetadata } from '../../services/llm/registry';
import type { ProviderId } from '../../services/llm/provider';
import { isTauriRuntime } from '../../services/ipc';
import { getLocalServiceStatus } from '../../services/localRuntime';
import {
  deleteKey,
  getKeyStatus,
  getLlmSettings,
  saveKey,
  saveLlmSettings,
  subscribeLlmSettings,
} from '../../services/settings';
import { monthlyUsage } from '../../services/brief/generate';
import { testConnection, type ConnectionTestOutcome } from '../../services/llm/testConnection';
import LocalModelCard from './LocalModelCard';
import { priceNoteFor } from './modelCatalog';
import { CUSTOM_MODEL_VALUE, modelFieldState, modelOptions } from './modelChoice';
import {
  draftMatchesSavedConnection,
  isDraftDirty,
  type LlmSettingsDraft,
} from './llmSettingsSync';
import { approxModelDownloadBytes } from './localSetupModel';
import { connectionLine, connectionTone } from './testConnectionModel';

interface ErrorInfo {
  code: string;
  message: string;
}

function describeError(error: unknown): ErrorInfo {
  if (error instanceof IpcError) return { code: error.code, message: error.message };
  if (error instanceof Error) return { code: 'E_INTERNAL', message: error.message };
  return { code: 'E_INTERNAL', message: 'The request failed for an unknown reason.' };
}

function ErrorNotice({ error, onRetry }: { error: ErrorInfo; onRetry: () => void }): JSX.Element {
  return (
    <div className="settings-banner settings-banner--danger" role="alert">
      <p className="settings-banner__text">
        <strong className="mono">{error.code}</strong> {error.message}
      </p>
      <button type="button" className="btn btn--sm" onClick={onRetry}>
        Retry
      </button>
    </div>
  );
}

/** Concise one-line rate/tier subtitle shown under a provider's default model. */
function providerCardMeta(metadata: ProviderMetadata): string {
  if (!metadata.available) return metadata.note;
  if (metadata.id === 'mock') return 'mock · Offline fixtures';
  if (metadata.id === 'ollama') return `${metadata.defaultModel} · Free local`;
  if (metadata.id === 'opencode') return `${metadata.defaultModel} · Subscription`;
  return `${metadata.defaultModel} · ${priceNoteFor(metadata.defaultModel)}`;
}

const NO_KEY_STATUS: LlmKeyStatus = { present: false, lastFour: null };

/**
 * Provider selection, model, budget, and API-key management.
 *
 * The screen writes through `services/settings.ts`: SQLite and the OS keychain
 * in the desktop shell, in-memory fallbacks in a browser. Keys are write-only
 * from the UI's point of view; status reports presence and the last four
 * characters only.
 */
export default function Providers(): JSX.Element {
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<ErrorInfo | null>(null);

  const [provider, setProvider] = useState<ProviderId>('mock');
  const [model, setModel] = useState('');
  const [customMode, setCustomMode] = useState(false);
  const [installedModels, setInstalledModels] = useState<readonly string[]>([]);
  const [baseUrl, setBaseUrl] = useState('');
  const [budget, setBudget] = useState('0');

  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [saveError, setSaveError] = useState<ErrorInfo | null>(null);
  /** The last settings the store confirmed; the form compares against these. */
  const [savedSettings, setSavedSettings] = useState<LlmSettings | null>(null);
  /** Settings written elsewhere (the top-bar model menu) while the form is dirty. */
  const [externalSettings, setExternalSettings] = useState<LlmSettings | null>(null);

  const [testing, setTesting] = useState(false);
  const [testOutcome, setTestOutcome] = useState<ConnectionTestOutcome | null>(null);

  const [keyStatus, setKeyStatus] = useState<LlmKeyStatus>(NO_KEY_STATUS);
  /** Per-provider key presence so cards show at a glance which hosted providers are keyed. */
  const [keyPresence, setKeyPresence] = useState<Partial<Record<ProviderId, boolean>>>({});
  const [keyInput, setKeyInput] = useState('');
  const [keyVisible, setKeyVisible] = useState(false);
  const [keyBusy, setKeyBusy] = useState(false);
  const [keyNotice, setKeyNotice] = useState<string | null>(null);
  const [keyError, setKeyError] = useState<ErrorInfo | null>(null);
  const [keyFailedAction, setKeyFailedAction] = useState<'save' | 'delete' | 'status' | null>(null);
  const [keyConfirming, setKeyConfirming] = useState(false);

  const deleteTriggerRef = useRef<HTMLButtonElement>(null);
  const deleteCancelRef = useRef<HTMLButtonElement>(null);
  const keyInputRef = useRef<HTMLInputElement>(null);
  const deleteReturnFocus = useRef(false);
  /** Bumped whenever the tested pair changes, so a late result is discarded. */
  const connectionRunRef = useRef(0);
  /** The form as of this render, readable from the settings subscription. */
  const draftRef = useRef<LlmSettingsDraft>({
    provider: 'mock',
    model: '',
    baseUrl: '',
    budget: '0',
  });
  const draftDirtyRef = useRef(false);

  const [usage, setUsage] = useState<MonthUsage | null>(null);
  const [usageStatus, setUsageStatus] = useState<'idle' | 'loading' | 'ready' | 'failed'>('idle');
  const [usageError, setUsageError] = useState<ErrorInfo | null>(null);

  const modelHintBase = useId();
  const browserMode = !isTauriRuntime();
  const selected = PROVIDERS.find((metadata) => metadata.id === provider);
  const billing = providerBillingFor(provider);

  const draft: LlmSettingsDraft = { provider, model, baseUrl, budget };
  const formDirty = savedSettings !== null && isDraftDirty(draft, savedSettings);
  // `Test connection` resolves the saved pair, never the form's unsaved edits.
  const connectionStale =
    savedSettings === null || !draftMatchesSavedConnection(draft, savedSettings);
  draftRef.current = draft;
  draftDirtyRef.current = formDirty;

  /**
   * This month's stored brief usage. The service caches the read once per
   * session, so opening Settings after a brief does not issue another query;
   * browser mode has no persistent usage and says so instead of showing zero.
   */
  const loadUsage = useCallback(async () => {
    if (browserMode) {
      setUsage(null);
      setUsageStatus('ready');
      setUsageError(null);
      return;
    }

    setUsageStatus('loading');
    setUsageError(null);
    try {
      setUsage(await monthlyUsage());
      setUsageStatus('ready');
    } catch (error) {
      setUsage(null);
      setUsageStatus('failed');
      setUsageError(describeError(error));
    }
  }, [browserMode]);

  useEffect(() => {
    void loadUsage();
  }, [loadUsage]);

  /** Copies stored settings into the form and clears the save feedback. */
  const applySettings = useCallback((settings: LlmSettings): void => {
    setProvider(settings.provider);
    setModel(settings.model);
    setBaseUrl(settings.baseUrl ?? '');
    setBudget(String(settings.monthlyBudgetUsd));
    setCustomMode(false);
    setSaved(false);
    setSaveError(null);
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const settings = await getLlmSettings();
      setSavedSettings(settings);
      applySettings(settings);
      setLoading(false);
    } catch (error) {
      setLoadError(describeError(error));
      setLoading(false);
    }
  }, [applySettings]);

  useEffect(() => {
    void load();
  }, [load]);

  // Read key presence across all hosted providers once on mount so the provider
  // cards can display which ones already have stored keys.
  useEffect(() => {
    let cancelled = false;
    void Promise.all(
      KEY_PROVIDER_IDS.map(async (id) => {
        try {
          const status = await getKeyStatus(id);
          return [id, status.present] as const;
        } catch {
          return [id, false] as const;
        }
      }),
    ).then((entries) => {
      if (cancelled) return;
      const next: Partial<Record<ProviderId, boolean>> = {};
      for (const [id, present] of entries) next[id] = present;
      setKeyPresence(next);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  // The screen stays mounted while the top-bar model menu saves a new pair.
  // Adopt a write the form does not contradict; while the form is dirty, keep
  // the edits and offer the new settings instead of overwriting them. A write
  // that matches the form is our own save (or an identical write), so it only
  // refreshes the baseline.
  useEffect(
    () =>
      subscribeLlmSettings((incoming) => {
        setSavedSettings(incoming);
        if (!isDraftDirty(draftRef.current, incoming)) {
          setExternalSettings(null);
          applySettings(incoming);
          return;
        }
        if (draftDirtyRef.current) {
          setExternalSettings(incoming);
          return;
        }
        setExternalSettings(null);
        applySettings(incoming);
      }),
    [applySettings],
  );

  // Local tags feed the model selector. Only Local reads the server; browser
  // mode and every other provider have none.
  useEffect(() => {
    if (provider !== 'ollama' || browserMode) {
      setInstalledModels([]);
      return undefined;
    }

    let cancelled = false;
    getLocalServiceStatus()
      .then((status) => {
        if (!cancelled) setInstalledModels(status.models);
      })
      .catch(() => {
        if (!cancelled) setInstalledModels([]);
      });

    return () => {
      cancelled = true;
    };
  }, [provider, browserMode]);

  // A result belongs to the provider and model it ran against; changing either
  // (or the base URL) makes it stale, so it disappears rather than describing a
  // different pair.
  useEffect(() => {
    connectionRunRef.current += 1;
    setTestOutcome(null);
    setTesting(false);
  }, [provider, model, baseUrl]);

  /**
   * The local card reports its tags after every successful read; keep the
   * previous array when they match, so its one-second poll does not re-render
   * the selector.
   */
  const storeInstalledModels = useCallback((models: readonly string[]) => {
    setInstalledModels((previous) => {
      if (
        previous.length === models.length &&
        previous.every((tag, index) => tag === models[index])
      ) {
        return previous;
      }
      return models;
    });
  }, []);

  const refreshKeyStatus = useCallback(async (id: ProviderId) => {
    setKeyError(null);
    setKeyFailedAction(null);
    try {
      const status = await getKeyStatus(id);
      setKeyStatus(status);
      setKeyPresence((previous) => ({ ...previous, [id]: status.present }));
    } catch (error) {
      setKeyError(describeError(error));
      setKeyFailedAction('status');
    }
  }, []);

  useEffect(() => {
    if (loading) return;
    const metadata = PROVIDERS.find((candidate) => candidate.id === provider);
    if (metadata === undefined || !metadata.needsKey) {
      setKeyStatus(NO_KEY_STATUS);
      setKeyError(null);
      return;
    }
    void refreshKeyStatus(provider);
  }, [loading, provider, refreshKeyStatus]);

  // Removal is two-step (the board's and library's inline confirm): focus moves
  // to Cancel, and closing returns it to the trigger, or to the key field once
  // the removal disabled that trigger.
  useEffect(() => {
    if (keyConfirming) {
      deleteCancelRef.current?.focus();
      return;
    }
    if (!deleteReturnFocus.current) return;
    deleteReturnFocus.current = false;
    const trigger = deleteTriggerRef.current;
    if (trigger !== null && !trigger.disabled) trigger.focus();
    else keyInputRef.current?.focus();
  }, [keyConfirming]);

  function cancelKeyDelete(): void {
    deleteReturnFocus.current = true;
    setKeyConfirming(false);
  }

  /** Escape aborts the pending removal from anywhere in the key card. */
  function handleKeySectionKeyDown(event: KeyboardEvent<HTMLElement>): void {
    if (!keyConfirming || event.key !== 'Escape') return;
    event.preventDefault();
    cancelKeyDelete();
  }

  function selectProvider(id: ProviderId): void {
    // The card is already active: clicking it must not reset a custom model id.
    if (id === provider) return;

    const metadata = PROVIDERS.find((candidate) => candidate.id === id);
    if (metadata === undefined || !metadata.available) return;

    setProvider(id);
    setCustomMode(false);
    setSaved(false);
    setSaveError(null);
    setKeyInput('');
    setKeyVisible(false);
    setKeyNotice(null);
    // A pending removal belongs to the provider it names, not the new one.
    deleteReturnFocus.current = false;
    setKeyConfirming(false);
    // Returning to the currently saved provider restores its saved model;
    // switching to a different provider preselects that provider's default.
    if (savedSettings !== null && savedSettings.provider === id) {
      setModel(savedSettings.model.trim().length > 0 ? savedSettings.model : metadata.defaultModel);
    } else {
      setModel(metadata.defaultModel);
    }
  }

  async function handleSave(event?: FormEvent<HTMLFormElement>): Promise<void> {
    event?.preventDefault();
    if (selected !== undefined && !selected.available) {
      setSaveError({
        code: 'E_VALIDATION',
        message: `${selected.label} is not available in this build. Choose a different provider.`,
      });
      setSaved(false);
      return;
    }

    const budgetValue = budget.trim().length === 0 ? 0 : Number(budget);
    if (!Number.isFinite(budgetValue) || budgetValue < 0) {
      setSaveError({
        code: 'E_VALIDATION',
        message: 'Enter a monthly budget of 0 or more.',
      });
      setSaved(false);
      return;
    }

    setSaving(true);
    setSaved(false);
    setSaveError(null);
    try {
      const stored = await saveLlmSettings({
        provider,
        model: model.trim(),
        baseUrl: baseUrl.trim(),
        monthlyBudgetUsd: budgetValue,
      });
      setSavedSettings(stored);
      setExternalSettings(null);
      applySettings(stored);
      setSaved(true);
    } catch (error) {
      setSaveError(describeError(error));
    } finally {
      setSaving(false);
    }
  }

  /**
   * Ask the resolved provider one short question. The service never throws;
   * a failure is an outcome so the button can offer a retry. A result that
   * arrives after the selection changed is dropped.
   */
  async function handleTestConnection(): Promise<void> {
    const run = connectionRunRef.current + 1;
    connectionRunRef.current = run;
    setTesting(true);
    setTestOutcome(null);
    try {
      const outcome = await testConnection();
      if (connectionRunRef.current === run) setTestOutcome(outcome);
    } finally {
      if (connectionRunRef.current === run) setTesting(false);
    }
  }

  async function handleKeySave(event?: FormEvent<HTMLFormElement>): Promise<void> {
    event?.preventDefault();
    const trimmed = keyInput.trim();
    if (trimmed.length === 0) {
      setKeyError({ code: 'E_VALIDATION', message: 'Enter an API key first.' });
      return;
    }

    setKeyBusy(true);
    setKeyError(null);
    setKeyFailedAction(null);
    setKeyNotice(null);
    try {
      const status = await saveKey(provider, trimmed);
      setKeyStatus(status);
      setKeyPresence((previous) => ({ ...previous, [provider]: status.present }));
      setKeyInput('');
      setKeyVisible(false);
      setKeyNotice('Key saved. It is checked on your first brief.');
    } catch (error) {
      setKeyError(describeError(error));
      setKeyFailedAction('save');
    } finally {
      setKeyBusy(false);
    }
  }

  async function handleKeyDelete(): Promise<void> {
    setKeyBusy(true);
    setKeyError(null);
    setKeyFailedAction(null);
    setKeyNotice(null);
    try {
      const status = await deleteKey(provider);
      setKeyStatus(status);
      setKeyPresence((previous) => ({ ...previous, [provider]: status.present }));
      setKeyInput('');
      setKeyVisible(false);
      setKeyNotice('Key removed.');
      deleteReturnFocus.current = true;
      setKeyConfirming(false);
    } catch (error) {
      setKeyError(describeError(error));
      setKeyFailedAction('delete');
    } finally {
      setKeyBusy(false);
    }
  }

  /** Retry the key action that failed, not just the status read. */
  function retryKeyAction(): void {
    if (keyFailedAction === 'save') void handleKeySave();
    else if (keyFailedAction === 'delete') void handleKeyDelete();
    else void refreshKeyStatus(provider);
  }

  const keyStatusText = keyStatus.present
    ? `Key saved — ends in ••••${keyStatus.lastFour ?? ''}`
    : 'No key stored for this provider.';

  /** The model the local card reports on: the field value, else the provider default. */
  const localModel = model.trim().length > 0 ? model.trim() : (selected?.defaultModel ?? '');

  /**
   * The billing line under the model field: local providers are free, OpenCode
   * Go is a subscription, and a hosted provider shows its list price when the
   * model is in the table. `localModel` is the field value or the provider
   * default, so the line names the model the next run would call.
   */
  const priceForModel = modelPriceFor(localModel);
  const costHint =
    provider === 'mock' || provider === 'ollama'
      ? 'Runs on this machine; no API charge.'
      : provider === 'opencode'
        ? 'Included in the OpenCode Go subscription; no per-token charge.'
        : priceForModel === null
          ? 'No list price is known for this model.'
          : `List price: $${priceForModel.inputPerMillionUsd.toFixed(2)} input / $${priceForModel.outputPerMillionUsd.toFixed(2)} output per 1M tokens (estimate, as of ${PRICING_AS_OF}).`;

  /** Mock has one fixed model, so the custom entry is hidden there. */
  const allowCustom = provider !== 'mock';
  const options = modelOptions({
    models: selected?.models ?? [],
    defaultModel: selected?.defaultModel ?? '',
    local: provider === 'ollama',
    installed: installedModels,
    sizeFor: approxModelDownloadBytes,
    allowCustom,
  });
  const field = modelFieldState({ model, options, customMode, allowCustom });
  const modelHintId = `llm-model-hint-${modelHintBase}`;

  /** This month's estimated spend, derived on read from the stored usage. */
  const monthSpend = usage === null ? null : estimateMonthlySpend(usage);

  return (
    <div className="settings">
      {loading ? (
        <section className="card settings__card" aria-busy="true">
          <p className="key-meta" role="status">
            Loading settings…
          </p>
        </section>
      ) : null}

      {loadError !== null ? (
        <section className="card settings__card">
          <h2 className="settings__card-title">LLM settings</h2>
          <ErrorNotice error={loadError} onRetry={() => void load()} />
        </section>
      ) : null}

      {!loading && loadError === null ? (
        <>
          <section className="card settings__card" aria-labelledby="provider-heading">
            <h2 className="settings__card-title" id="provider-heading">
              LLM provider
            </h2>
            <p className="settings__card-sub">
              Choose the provider and model used to draft paper briefs. Quote grounding and
              validation always run locally.
            </p>

            {externalSettings !== null ? (
              <div className="settings-banner settings-banner--accent" role="status">
                <p className="settings-banner__text">
                  {`The model was changed elsewhere to ${externalSettings.provider}${
                    externalSettings.model.length > 0 ? `, ${externalSettings.model}` : ''
                  }.`}{' '}
                  Save to keep this form, or use the new settings.
                </p>
                <button
                  type="button"
                  className="btn btn--sm"
                  onClick={() => {
                    applySettings(externalSettings);
                    setExternalSettings(null);
                  }}
                >
                  Use new settings
                </button>
              </div>
            ) : null}

            <div className="provider-grid" role="radiogroup" aria-label="LLM provider">
              {PROVIDERS.map((metadata) => {
                const active = metadata.id === provider;
                const hasKey = keyPresence[metadata.id] === true;
                return (
                  <button
                    key={metadata.id}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    aria-disabled={!metadata.available}
                    disabled={!metadata.available}
                    className={
                      active ? 'provider-option provider-option--active' : 'provider-option'
                    }
                    onClick={() => selectProvider(metadata.id)}
                  >
                    <span className="provider-option__head">
                      <span className="provider-option__icon" aria-hidden="true">
                        <ProviderLogo provider={metadata.id} size={17} />
                      </span>
                      <span className="provider-option__name">{metadata.label}</span>
                      <span className="provider-option__badges">
                        {!metadata.available ? (
                          <span className="provider-badge">unavailable</span>
                        ) : !metadata.needsKey ? (
                          <span className="provider-badge">no key</span>
                        ) : hasKey ? (
                          <span className="provider-badge provider-badge--ok">key saved</span>
                        ) : null}
                      </span>
                    </span>
                    <span className="provider-option__note">{providerCardMeta(metadata)}</span>
                  </button>
                );
              })}
            </div>

            {selected !== undefined ? (
              <div className="provider-detail-head">
                <span className="provider-detail-head__icon" aria-hidden="true">
                  <ProviderLogo provider={selected.id} size={18} />
                </span>
                <div className="provider-detail-head__body">
                  <div className="provider-detail-head__row">
                    <strong className="provider-detail-head__title">{selected.label}</strong>
                    {selected.docsUrl.length > 0 ? (
                      <a
                        className="provider-detail-head__docs"
                        href={selected.docsUrl}
                        target="_blank"
                        rel="noreferrer"
                      >
                        {selected.label} API documentation
                        <ExternalLinkIcon size={12} />
                      </a>
                    ) : null}
                  </div>
                  <p className="provider-detail-head__note">{selected.note}</p>
                </div>
              </div>
            ) : null}

            {selected !== undefined && !selected.available ? (
              <p className="key-meta" role="alert">
                {selected.label}: {selected.note} Pick a different provider before saving.
              </p>
            ) : null}

            <form className="provider-form" onSubmit={(event) => void handleSave(event)} noValidate>
              <div
                className={
                  billing === 'metered'
                    ? 'provider-form__grid provider-form__grid--metered'
                    : 'provider-form__grid'
                }
              >
                <div className="field">
                  <label className="field__label" htmlFor="llm-model">
                    Model
                  </label>
                  <select
                    id="llm-model"
                    className="input"
                    value={field.selectValue}
                    aria-describedby={modelHintId}
                    onChange={(event) => {
                      const value = event.target.value;
                      if (value === CUSTOM_MODEL_VALUE) {
                        setCustomMode(true);
                        return;
                      }
                      setCustomMode(false);
                      setModel(value);
                      setSaved(false);
                    }}
                  >
                    {options.map((option) => (
                      <option key={option.id} value={option.id}>
                        {option.label}
                      </option>
                    ))}
                  </select>

                  {field.custom ? (
                    <div className="field provider-form__custom">
                      <label className="field__label" htmlFor="llm-model-custom">
                        Custom model id
                      </label>
                      <input
                        id="llm-model-custom"
                        className="input mono"
                        type="text"
                        value={model}
                        placeholder={selected?.defaultModel ?? ''}
                        spellCheck={false}
                        onChange={(event) => {
                          setModel(event.target.value);
                          setSaved(false);
                        }}
                      />
                    </div>
                  ) : null}

                  {provider === 'ollama' ? (
                    <span className="field__hint" id={modelHintId}>
                      Runs on this machine; no API charge. A 4B model needs about 4-5 GB of RAM.{' '}
                      {installedModels.length > 0
                        ? `Installed: ${installedModels.join(', ')}.`
                        : 'No model installed yet; setup downloads the one you pick.'}
                    </span>
                  ) : provider === 'mock' ? (
                    <span className="field__hint" id={modelHintId}>
                      Built in; no network, no key.
                    </span>
                  ) : (
                    <span className="field__hint" id={modelHintId}>
                      {costHint}
                    </span>
                  )}
                </div>

                {billing === 'metered' ? (
                  <div className="field">
                    <label className="field__label" htmlFor="llm-budget">
                      Monthly budget (USD)
                    </label>
                    <input
                      id="llm-budget"
                      className="input"
                      type="number"
                      min={0}
                      step="0.01"
                      inputMode="decimal"
                      value={budget}
                      onChange={(event) => {
                        setBudget(event.target.value);
                        setSaved(false);
                      }}
                    />
                    <span className="field__hint">0 means no limit tracked.</span>
                  </div>
                ) : null}
              </div>

              {selected !== undefined && selected.id === 'opencode' ? (
                <div className="field">
                  <label className="field__label" htmlFor="llm-base-url">
                    API base URL
                  </label>
                  <input
                    id="llm-base-url"
                    className="input mono"
                    type="url"
                    value={baseUrl}
                    placeholder="https://gateway.example/v1"
                    spellCheck={false}
                    onChange={(event) => {
                      setBaseUrl(event.target.value);
                      setSaved(false);
                    }}
                  />
                  <span className="field__hint">
                    Chat-completions root (https://). Models: {selected.models.join(' / ')}.
                  </span>
                </div>
              ) : null}

              <div className="provider-form__actions">
                <button type="submit" className="btn btn--primary btn--sm" disabled={saving}>
                  {saving ? 'Saving…' : 'Save'}
                </button>
                {formDirty && savedSettings !== null ? (
                  <button
                    type="button"
                    className="btn btn--sm"
                    disabled={saving}
                    onClick={() => applySettings(savedSettings)}
                  >
                    Reset
                  </button>
                ) : null}
                <button
                  type="button"
                  className="btn btn--sm"
                  onClick={() => void handleTestConnection()}
                  disabled={testing || connectionStale}
                  aria-describedby={connectionStale ? 'llm-test-hint' : undefined}
                >
                  {testing ? 'Testing…' : 'Test connection'}
                </button>
                {saved ? (
                  <span className="provider-form__status provider-form__status--ok" role="status">
                    Saved
                  </span>
                ) : formDirty ? (
                  <span className="provider-form__status">Unsaved changes</span>
                ) : null}
              </div>

              {connectionStale ? (
                <p className="field__hint provider-form__inline-hint" id="llm-test-hint">
                  {savedSettings === null
                    ? 'Test connection checks the saved settings; wait for them to load.'
                    : 'Save to test: the form differs from the saved provider, model, or base URL.'}
                </p>
              ) : null}

              {testOutcome !== null ? (
                <p
                  className={
                    connectionTone(testOutcome) === 'ok'
                      ? 'provider-form__test-result provider-form__test-result--ok'
                      : 'provider-form__test-result provider-form__test-result--error'
                  }
                  role={testOutcome.status === 'ok' ? 'status' : 'alert'}
                >
                  {connectionLine(testOutcome)}
                </p>
              ) : null}

              {saveError !== null ? (
                <ErrorNotice error={saveError} onRetry={() => void handleSave()} />
              ) : null}
            </form>

            <div className="provider-usage" role="status">
              {browserMode ? (
                <span>This month&apos;s spend is not available in the browser.</span>
              ) : usageStatus === 'loading' || usageStatus === 'idle' ? (
                <span>Reading this month&apos;s usage…</span>
              ) : usageStatus === 'failed' ? (
                <>
                  <span>
                    This month&apos;s usage could not be read
                    {usageError === null ? '' : ` (${usageError.code})`}.
                  </span>
                  <button
                    type="button"
                    className="btn btn--sm"
                    onClick={() => void loadUsage()}
                  >
                    Retry
                  </button>
                </>
              ) : monthSpend !== null ? (
                <span>
                  This month: {formatBudgetUsd(monthSpend.usd)} across {monthSpend.calls}{' '}
                  {monthSpend.calls === 1 ? 'call' : 'calls'}
                  {monthSpend.unpricedModels.length > 0
                    ? `; ${monthSpend.unpricedModels.length} ${
                        monthSpend.unpricedModels.length === 1 ? 'model has' : 'models have'
                      } no list price, so their tokens count as zero.`
                    : '.'}
                </span>
              ) : null}
            </div>
          </section>

          {provider === 'ollama' ? (
            <LocalModelCard model={localModel} onInstalledModels={storeInstalledModels} />
          ) : null}

          {selected?.needsKey === true ? (
            <section
              className="card settings__card"
              aria-labelledby="key-heading"
              onKeyDown={handleKeySectionKeyDown}
            >
              <div className="key-card__head">
                <div>
                  <h2 className="settings__card-title" id="key-heading">
                    API key
                  </h2>
                  <p className="settings__card-sub">{keyStatusText}</p>
                </div>
                <span
                  className={
                    keyStatus.present
                      ? 'provider-badge provider-badge--ok'
                      : 'provider-badge'
                  }
                >
                  {keyStatus.present ? 'stored' : 'not set'}
                </span>
              </div>

              <form
                className="key-row"
                onSubmit={(event) => void handleKeySave(event)}
                noValidate
              >
                <span className="key-row__icon" aria-hidden="true">
                  <KeyIcon size={16} />
                </span>
                <label className="sr-only" htmlFor="provider-key">
                  {selected.label} API key
                </label>
                <div className="key-row__input-wrap">
                  <input
                    ref={keyInputRef}
                    id="provider-key"
                    className="input"
                    type={keyVisible ? 'text' : 'password'}
                    value={keyInput}
                    onChange={(event) => {
                      setKeyInput(event.target.value);
                      setKeyNotice(null);
                    }}
                    placeholder={`Paste ${selected.label} API key`}
                    aria-label={`${selected.label} API key`}
                    autoComplete="off"
                    spellCheck={false}
                  />
                  <button
                    type="button"
                    className="key-row__reveal"
                    onClick={() => setKeyVisible((visible) => !visible)}
                    aria-label={keyVisible ? 'Hide API key' : 'Show API key'}
                    aria-pressed={keyVisible}
                    title={keyVisible ? 'Hide API key' : 'Show API key'}
                  >
                    {keyVisible ? <EyeOffIcon size={15} /> : <EyeIcon size={15} />}
                  </button>
                </div>
                <button
                  type="submit"
                  className="btn btn--primary btn--sm"
                  disabled={keyBusy || keyInput.trim().length === 0}
                >
                  {keyBusy ? 'Saving…' : 'Save key'}
                </button>
                {keyConfirming ? null : (
                  <button
                    ref={deleteTriggerRef}
                    type="button"
                    className="btn btn--sm"
                    onClick={() => {
                      setKeyError(null);
                      setKeyConfirming(true);
                    }}
                    disabled={keyBusy || !keyStatus.present}
                  >
                    Delete key…
                  </button>
                )}
              </form>

              {keyConfirming ? (
                <div
                  className="key-confirm"
                  role="group"
                  aria-label={`Confirm removing the ${selected.label} API key`}
                >
                  <p className="key-meta">
                    Remove the stored {selected.label} key? It is deleted from the credential store
                    and cannot be restored.
                  </p>
                  <div className="form-row">
                    <button
                      type="button"
                      className="btn btn--sm btn--danger"
                      onClick={() => void handleKeyDelete()}
                      disabled={keyBusy}
                    >
                      {keyBusy ? 'Removing…' : `Delete ${selected.label} key`}
                    </button>
                    <button
                      ref={deleteCancelRef}
                      type="button"
                      className="btn btn--sm"
                      onClick={cancelKeyDelete}
                      disabled={keyBusy}
                    >
                      Cancel
                    </button>
                  </div>
                </div>
              ) : null}

              <p className="key-meta">
                {browserMode
                  ? 'Browser mode: keys do not persist in browser mode. They are held in memory for this session only.'
                  : 'The key is stored in the OS credential store and is never written to the database or logs.'}
              </p>

              {keyNotice !== null ? (
                <p className="key-meta provider-form__status--ok" role="status">
                  {keyNotice}
                </p>
              ) : null}
              {keyError !== null ? <ErrorNotice error={keyError} onRetry={retryKeyAction} /> : null}
            </section>
          ) : null}
        </>
      ) : null}

      <section className="card settings__card" aria-labelledby="privacy-heading">
        <h2 className="settings__card-title" id="privacy-heading">
          Data handling
        </h2>
        <div className="privacy">
          <p className="privacy__title">Source text leaves the machine with a hosted provider</p>
          <p>
            Papers stay on this machine. To generate a brief, the text of the selected sections is
            sent to the chosen provider under its terms. The mock provider makes no network request
            and never sends source text anywhere.
          </p>
          <p>API keys never leave the OS keychain; they are not stored in the database.</p>
        </div>
      </section>
    </div>
  );
}
