/**
 * The top-bar model menu (TASKS M2-19).
 *
 * The status pill keeps its old look and text, but is now a button that opens a
 * listbox of the models this machine can actually run: installed local tags,
 * the models of providers with a stored key, and Mock. Choosing one saves the
 * provider and model together through `services/settings.ts`, so the shell and
 * the reader follow without a reload. `Model settings…` stays one click away
 * for keys, base URL and local setup.
 */

import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import { ProviderLogo } from '../../components/Icons';
import { describeError, errorLike, errorMessage, type ErrorLike } from '../../lib/errors';
import { KEY_PROVIDER_IDS, type LlmSettings } from '../../services/contracts';
import { isTauriRuntime } from '../../services/ipc';
import type { ProviderId } from '../../services/llm/provider';
import { getLocalServiceStatus } from '../../services/localRuntime';
import { getKeyStatus, saveLlmSettings } from '../../services/settings';
import { useCloseOnDialogOpen } from '../library/modalStack';
import {
  effectiveModelLabel,
  providerLabelForId,
  topbarStatusLabel,
} from '../reader/briefAckModel';
import {
  catalogEntryCount,
  modelCatalog,
  type CatalogEntry,
  type CatalogGroup,
} from './modelCatalog';
import { modelSwitchPlan } from './modelChoice';

export interface ModelSwitcherProps {
  settings: LlmSettings | null;
  /** Set when the shell's first settings read failed; offers a retry. */
  settingsError: ErrorLike | null;
  /** Asks the shell to read the settings again. */
  onRetrySettings: () => void;
}

type Availability =
  | { status: 'loading' }
  | { status: 'ready'; keyed: ProviderId[]; localModels: string[] }
  | { status: 'failed'; error: ErrorLike };

/** Keyed providers; ollama is skipped because it needs no key. */
const KEYED_PROVIDERS = KEY_PROVIDER_IDS.filter((provider) => provider !== 'ollama');

const MENU_PANEL_STYLE = {
  position: 'absolute',
  top: 'calc(100% + 6px)',
  right: 0,
  zIndex: 45,
  display: 'grid',
  gap: 2,
  width: 320,
  maxHeight: 420,
  overflowY: 'auto',
  padding: 6,
  border: '1px solid var(--line-strong)',
  borderRadius: 'var(--radius-md)',
  background: 'var(--panel)',
  boxShadow: 'var(--shadow-card)',
} as const;

const ERROR_LINE_STYLE = {
  margin: 0,
  color: 'var(--danger)',
} as const;

export function ModelSwitcher({ settings, settingsError, onRetrySettings }: ModelSwitcherProps) {
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [availability, setAvailability] = useState<Availability>({ status: 'loading' });
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [failedEntry, setFailedEntry] = useState<CatalogEntry | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const requestRef = useRef(0);

  const provider = settings?.provider ?? 'mock';
  const model = settings?.model ?? '';
  // Until the shell's first settings read lands, the provider is unknown: the
  // pill must not claim "Offline" for a configuration it has not seen yet.
  const status = settings === null ? null : topbarStatusLabel(provider, model);
  // A failed first read must not leave the pill on "Checking models…" forever.
  const settingsUnavailable = settings === null && settingsError !== null;
  const triggerTitle = settingsUnavailable
    ? `Model settings could not be read: ${errorMessage(settingsError)}`
    : status === null
      ? 'Checking which model providers are available'
      : `${providerLabelForId(provider)} — ${effectiveModelLabel(provider, model)}`;

  const close = useCallback((): void => {
    setOpen(false);
  }, []);

  // A dialog opening above the top bar (a drag-and-drop import) closes this
  // menu instead of leaving it floating over the backdrop.
  useCloseOnDialogOpen(open, close);

  const load = useCallback(async (): Promise<void> => {
    const token = requestRef.current + 1;
    requestRef.current = token;
    setAvailability({ status: 'loading' });
    setSaveError(null);

    try {
      const checks = await Promise.all(KEYED_PROVIDERS.map((id) => getKeyStatus(id)));
      const keyed: ProviderId[] = [];
      KEYED_PROVIDERS.forEach((id, index) => {
        if (checks[index]?.present === true) keyed.push(id);
      });
      // A missing or failing local service must only omit Local, not blank the
      // whole menu: the keys and Mock stay usable without it.
      let localModels: string[] = [];
      if (isTauriRuntime()) {
        try {
          localModels = (await getLocalServiceStatus()).models;
        } catch {
          localModels = [];
        }
      }
      if (requestRef.current !== token) return;
      setAvailability({ status: 'ready', keyed, localModels });
    } catch (caught: unknown) {
      if (requestRef.current !== token) return;
      setAvailability({ status: 'failed', error: errorLike(caught) });
    }
  }, []);

  // One read per opening; closing resets the cache and the save feedback.
  useEffect(() => {
    if (open) {
      void load();
      return;
    }
    requestRef.current += 1;
    setAvailability({ status: 'loading' });
    setSaveError(null);
    setFailedEntry(null);
    setSaving(false);
  }, [open, load]);

  useEffect(() => {
    if (!open) return undefined;

    const handlePointerDown = (event: PointerEvent): void => {
      if (rootRef.current !== null && event.target instanceof Node) {
        if (!rootRef.current.contains(event.target)) close();
      }
    };
    document.addEventListener('pointerdown', handlePointerDown);
    return () => document.removeEventListener('pointerdown', handlePointerDown);
  }, [open, close]);

  // Focus the current model once the list exists; while loading or failed, the
  // panel itself takes focus so Escape and Tab already work.
  useEffect(() => {
    if (!open) return;
    if (availability.status !== 'ready' || settings === null) {
      menuRef.current?.focus();
      return;
    }
    const selected =
      menuRef.current?.querySelector<HTMLElement>('[role="option"][aria-selected="true"]') ??
      menuRef.current?.querySelector<HTMLElement>('[role="option"]');
    selected?.focus();
  }, [open, availability, settings]);

  const moveFocus = (direction: 1 | -1 | 'first' | 'last'): void => {
    const items = Array.from(
      menuRef.current?.querySelectorAll<HTMLElement>('[role="option"]') ?? [],
    );
    if (items.length === 0) return;

    const currentIndex = items.findIndex((item) => item === document.activeElement);
    let nextIndex = 0;
    if (direction === 'first') nextIndex = 0;
    else if (direction === 'last') nextIndex = items.length - 1;
    else if (currentIndex === -1) nextIndex = direction === 1 ? 0 : items.length - 1;
    else nextIndex = (currentIndex + direction + items.length) % items.length;
    items[nextIndex]?.focus();
  };

  const handleMenuKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key === 'Escape') {
      event.preventDefault();
      close();
      triggerRef.current?.focus();
      return;
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      moveFocus(1);
      return;
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      moveFocus(-1);
      return;
    }
    if (event.key === 'Home') {
      event.preventDefault();
      moveFocus('first');
      return;
    }
    if (event.key === 'End') {
      event.preventDefault();
      moveFocus('last');
    }
  };

  const choose = (entry: CatalogEntry): void => {
    if (saving) return;
    if (entry.current) {
      close();
      triggerRef.current?.focus();
      return;
    }

    // Settings arrive from the shell after first paint. A switch re-sends the
    // stored base URL and budget, so without them the save is refused rather
    // than writing a zero budget over a configured one.
    const plan = modelSwitchPlan(entry, settings);
    if (!plan.ok) {
      setFailedEntry(entry);
      setSaveError('Settings are still loading. Try again in a moment.');
      return;
    }

    setSaving(true);
    setSaveError(null);
    setFailedEntry(entry);
    void saveLlmSettings(plan.payload)
      .then(() => {
        close();
        triggerRef.current?.focus();
      })
      .catch((caught: unknown) => {
        // Keep the menu open so the failed entry stays visible.
        setSaveError(describeError(caught));
      })
      .finally(() => {
        setSaving(false);
      });
  };

  // Entries that cannot be saved yet are not offered: `settings === null` keeps
  // the menu in its loading state instead of showing choices that would fail.
  const menuReady = availability.status === 'ready' && settings !== null;
  const menuChecking = !menuReady && availability.status !== 'failed' && !settingsUnavailable;

  const groups: CatalogGroup[] = menuReady
    ? modelCatalog({
        keyed: availability.keyed,
        localModels: availability.localModels,
        localConfigured: settings.provider === 'ollama',
        opencodeBaseUrl: settings.baseUrl ?? '',
        current: { provider, model: effectiveModelLabel(provider, model) },
      })
    : [];
  const entryCount = menuReady ? catalogEntryCount(groups) : 0;

  return (
    <div ref={rootRef} style={{ position: 'relative' }}>
      <button
        ref={triggerRef}
        type="button"
        className="topbar__status"
        title={triggerTitle}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={
          settingsUnavailable
            ? 'Model: settings unavailable. Choose to try again.'
            : status === null
              ? 'Model: checking which providers are available. Choose another model.'
              : `Model: ${status.text}. Choose another model.`
        }
        onClick={() => {
          if (open) close();
          else setOpen(true);
        }}
        onKeyDown={(event) => {
          if (event.key === 'ArrowDown' && !open) {
            event.preventDefault();
            setOpen(true);
          }
        }}
      >
        <span className="dot" aria-hidden="true" />
        <span className="topbar__status__label">
          {settingsUnavailable
            ? 'Models unavailable'
            : status === null
              ? 'Checking models…'
              : status.text}
        </span>
        <span className="topbar__status__caret" aria-hidden="true">
          ▾
        </span>
      </button>

      {open ? (
        // The panel mixes a selection list with commands (retry, settings) and
        // status text, so it is a non-modal dialog; the model choices keep a
        // strict listbox of their own and arrow keys move real DOM focus
        // between its options, so no `aria-activedescendant` is involved.
        <div
          ref={menuRef}
          role="dialog"
          aria-label="Model menu"
          tabIndex={-1}
          onKeyDown={handleMenuKeyDown}
          style={MENU_PANEL_STYLE}
        >
          {menuChecking ? (
            <p className="field__hint" role="status" style={{ margin: 0, padding: '4px 6px' }}>
              Checking what you can use…
            </p>
          ) : null}

          {settingsUnavailable ? (
            <div role="alert" style={{ display: 'grid', gap: 6, padding: '4px 6px' }}>
              <p className="field__hint" style={{ margin: 0 }}>
                The model settings could not be read. {errorMessage(settingsError)}
              </p>
              <details className="field__hint" style={{ margin: 0 }}>
                <summary>Error details</summary>
                <p className="mono" style={{ margin: '4px 0 0' }}>
                  {settingsError.code}
                </p>
              </details>
              <button type="button" className="btn btn--sm" onClick={onRetrySettings}>
                Try again
              </button>
            </div>
          ) : null}

          {availability.status === 'failed' ? (
            <div role="alert" style={{ display: 'grid', gap: 6, padding: '4px 6px' }}>
              <p className="field__hint" style={{ margin: 0 }}>
                {errorMessage(availability.error)}
              </p>
              <details className="field__hint" style={{ margin: 0 }}>
                <summary>Error details</summary>
                <p className="mono" style={{ margin: '4px 0 0' }}>
                  {availability.error.code}
                </p>
              </details>
              <button type="button" className="btn btn--sm" onClick={() => void load()}>
                Try again
              </button>
            </div>
          ) : null}

          {menuReady ? (
            <div role="listbox" aria-label="Models" style={{ display: 'grid', gap: 2 }}>
              {groups.map((group) => (
                <div key={group.provider} role="group" aria-label={group.label}>
                  <p
                    className="field__label"
                    aria-hidden="true"
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 5,
                      margin: '6px 6px 2px',
                      fontSize: 12,
                    }}
                  >
                    <ProviderLogo provider={group.provider} size={13} />
                    {group.label}
                  </p>
                  {group.entries.map((entry) => (
                    <button
                      key={`${entry.provider}:${entry.model}`}
                      type="button"
                      role="option"
                      aria-selected={entry.current}
                      className={entry.current ? 'chip chip--active' : 'chip'}
                      disabled={saving}
                      onClick={() => choose(entry)}
                      style={{ width: '100%', justifyContent: 'space-between' }}
                    >
                      <span
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 6,
                          minWidth: 0,
                        }}
                      >
                        <span aria-hidden="true" style={{ width: 12, flex: '0 0 12px' }}>
                          {entry.current ? '✓' : ''}
                        </span>
                        <span
                          style={{
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                          }}
                        >
                          {entry.label}
                        </span>
                      </span>
                      <span className="field__hint" style={{ margin: 0, flex: '0 0 auto' }}>
                        {entry.note}
                      </span>
                    </button>
                  ))}
                </div>
              ))}
            </div>
          ) : null}

          {saving ? (
            <p className="field__hint" role="status" style={{ margin: 0, padding: '2px 6px' }}>
              Switching…
            </p>
          ) : null}

          {saveError === null ? null : (
            <div role="alert" style={{ display: 'grid', gap: 6, padding: '2px 6px' }}>
              <p className="field__hint" style={ERROR_LINE_STYLE}>
                {saveError}
              </p>
              <button
                type="button"
                className="btn btn--sm"
                disabled={saving || failedEntry === null}
                onClick={() => {
                  if (failedEntry !== null) choose(failedEntry);
                }}
              >
                Try again
              </button>
            </div>
          )}

          <div className="divider" style={{ margin: '4px 0' }} />

          <button
            type="button"
            className="chip"
            style={{ justifyContent: 'flex-start' }}
            onClick={() => {
              close();
              navigate('/settings');
            }}
          >
            Model settings…
          </button>

          {menuReady && entryCount === 1 ? (
            <p className="field__hint" style={{ margin: 0, padding: '2px 6px' }}>
              No API keys yet. Add one, or set up the local model, in Settings.
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
