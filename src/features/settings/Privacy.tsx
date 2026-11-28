/**
 * Plain-language privacy notice (TASKS M6-06, UX 12).
 *
 * Reads the live LLM settings, names exactly what leaves the machine when a
 * brief is generated, and records a per-provider acknowledgement for network
 * providers. Local providers (mock and Ollama) stay on this machine, so they
 * need no acknowledgement.
 */

import { useCallback, useEffect, useRef, useState, type JSX } from 'react';
import { messageFor } from '../../lib/errors';
import type { ProviderId } from '../../services/llm/provider';
import { getLlmSettings } from '../../services/settings';
import {
  ackLineFor,
  effectiveModelLabel,
  isLocalProvider,
  needsAck,
  providerLabelForId,
  readAck,
  writeAck,
  type PrivacyAck,
} from '../reader/briefAckModel';

type PrivacySettings = Awaited<ReturnType<typeof getLlmSettings>>;

type LoadState =
  | { status: 'loading' }
  | { status: 'ready'; settings: PrivacySettings }
  | { status: 'failed'; message: string };

interface PrivacyNoticeProps {
  settings: PrivacySettings;
  ack: PrivacyAck;
  onAcknowledge: (providerId: ProviderId) => void;
}

function errorMessage(error: unknown): string {
  return messageFor(error);
}

/** The local notice title; Mock and Ollama both keep the work on this machine. */
function localTitle(providerId: ProviderId): string {
  return providerId === 'ollama'
    ? 'Local (Ollama) - nothing leaves this machine'
    : 'Mock provider - nothing leaves this machine';
}

function PrivacyNotice({ settings, ack, onAcknowledge }: PrivacyNoticeProps): JSX.Element {
  const label = providerLabelForId(settings.provider);
  const model = effectiveModelLabel(settings.provider, settings.model);
  const local = isLocalProvider(settings.provider);
  const localOllama = settings.provider === 'ollama';
  const acknowledged = !needsAck(ack, settings.provider);

  return (
    <>
      <div className="privacy">
        <p className="privacy__title">
          {local
            ? localTitle(settings.provider)
            : 'Source text leaves this machine when a brief is generated'}
        </p>
        {localOllama ? (
          <p>
            Generating a brief runs <span className="mono">{model}</span> on this machine through
            Ollama. The paper text goes only to the local Ollama server at 127.0.0.1 and nothing
            leaves the computer.
          </p>
        ) : local ? (
          <p>
            Briefs run against offline fixtures. No paper text, title, or metadata is sent anywhere.
          </p>
        ) : (
          <p>
            Generating a brief sends the text of the selected paper sections to {label} ({model})
            under that provider&apos;s terms. Nothing else is sent.
          </p>
        )}
        <p>
          PDFs and extracted text stay on this machine. The database, notes, and annotations never
          leave it.
        </p>
        <p>
          API keys live in the OS keychain, not in the database, and are never included in a prompt.
        </p>
      </div>

      <p className="key-meta">
        Briefs currently use <strong>{label}</strong> with model{' '}
        <span className="mono">{model}</span>.
      </p>

      {local ? null : (
        <label
          htmlFor="privacy-ack"
          style={{ display: 'flex', alignItems: 'flex-start', gap: 8, marginTop: 10 }}
        >
          <input
            id="privacy-ack"
            type="checkbox"
            checked={acknowledged}
            disabled={acknowledged}
            onChange={(event) => {
              if (event.target.checked) onAcknowledge(settings.provider);
            }}
            style={{ marginTop: 2 }}
          />
          <span className="field__hint">
            {ackLineFor(label, model)}
            {acknowledged ? ' Acknowledged on this machine.' : ''}
          </span>
        </label>
      )}
    </>
  );
}

export default function Privacy({ active = true }: { active?: boolean }): JSX.Element {
  const [state, setState] = useState<LoadState>({ status: 'loading' });
  const [ack, setAck] = useState<PrivacyAck>(() => {
    try {
      return readAck(window.localStorage);
    } catch {
      return [];
    }
  });

  const load = useCallback(async () => {
    setState({ status: 'loading' });
    try {
      setState({ status: 'ready', settings: await getLlmSettings() });
    } catch (error) {
      setState({ status: 'failed', message: errorMessage(error) });
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // The panel stays mounted after its first visit; a save on Providers may have
  // changed the provider and model since, so re-read on each return.
  const wasActive = useRef(active);
  useEffect(() => {
    const resumed = active && !wasActive.current;
    wasActive.current = active;
    if (resumed) void load();
  }, [active, load]);

  const acknowledge = useCallback((providerId: ProviderId) => {
    try {
      setAck(writeAck(window.localStorage, providerId));
    } catch {
      // The checkbox stays in its previous state when storage is unavailable.
    }
  }, []);

  return (
    <div className="settings" style={{ marginTop: 14 }}>
      <section className="card settings__card" aria-labelledby="privacy-notice-heading">
        <h2 className="settings__card-title" id="privacy-notice-heading">
          Privacy
        </h2>
        <p className="settings__card-sub">
          Exactly what leaves this machine when you generate a brief.
        </p>

        {state.status === 'loading' ? (
          <p className="key-meta" role="status">
            Loading provider settings…
          </p>
        ) : null}

        {state.status === 'failed' ? (
          <div role="alert" style={{ marginTop: 12 }}>
            <p className="field__hint">{state.message}</p>
            <button
              type="button"
              className="btn btn--sm"
              style={{ marginTop: 8 }}
              onClick={() => void load()}
            >
              Retry
            </button>
          </div>
        ) : null}

        {state.status === 'ready' ? (
          <PrivacyNotice settings={state.settings} ack={ack} onAcknowledge={acknowledge} />
        ) : null}
      </section>
    </div>
  );
}
