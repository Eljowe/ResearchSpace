/**
 * The brief pane for a loaded PDF (TASKS M2-08..M2-10, UX 5.2).
 *
 * Four states around `generateGroundedBrief`: empty (with the reason the
 * action is disabled), generating (prompt -> model -> grounding), ready
 * (claims + coverage) and failed (code + retry). Claim rows and the coverage
 * badge own their own interactions; the reader passes callbacks down.
 */

import { useState } from 'react';
import { Link } from 'react-router-dom';
import { anchorsForClaim, sectionCoverage } from '../../lib/brief/coverage';
import { errorMessage } from '../../lib/errors';
import type {
  BriefGenerationPhase,
  BriefPipelineError,
  GroundedBriefReady,
} from '../../services/brief/generate';
import type { BriefUsage } from '../../services/llm/brief';
import type { ProviderId } from '../../services/llm/provider';
import {
  ackLineFor,
  attemptsLabel,
  effectiveModelLabel,
  formatTokenUsage,
  needsAck,
  providerLabelForId,
  providerLabelForModel,
  readAck,
  writeAck,
  type PrivacyAck,
} from './briefAckModel';
import { phaseText } from './briefPaneModel';
import { ClaimRow } from './ClaimRow';
import { CoverageBadge } from './CoverageBadge';

export type BriefPaneState =
  | { status: 'empty'; disabledReason: string | null }
  /** The click resolved the provider and its key; nothing has been sent yet. */
  | { status: 'loading' }
  | { status: 'generating'; phase: BriefGenerationPhase }
  | { status: 'ready'; result: GroundedBriefReady }
  | {
      status: 'failed';
      error: BriefPipelineError;
      /** Kept from the failed record when the caller still has it. */
      model?: string;
      usage?: BriefUsage;
      attempts?: number;
      /** App-authored next step, e.g. where a missing key is added. */
      hint?: string;
    };

/** The provider a generate action will call; carried by the reader. */
export interface BriefProviderInfo {
  id: ProviderId;
  label: string;
  model: string;
}

/** Why a configured provider cannot run; shown instead of a provider claim. */
export interface BriefProviderIssue {
  code: string;
  reason: string;
}

/** A section regeneration that stopped before calling the provider. */
export interface BriefRegenerateFailure {
  code: string;
  reason: string;
}

export interface BriefPaneProps {
  state: BriefPaneState;
  /** Small model line in the header, e.g. `mock, document mode`. */
  modelLabel: string;
  activeClaimId: string | null;
  regeneratingSectionId: string | null;
  /**
   * Provider that will draft the brief. Defaults to the offline mock the stub
   * reader uses; a network provider must pass its id so the first generate
   * asks for the privacy acknowledgement.
   */
  provider?: BriefProviderInfo;
  /** Set when the stored settings name a provider that has no usable key. */
  providerIssue?: BriefProviderIssue;
  /** True while the provider and its key are being read for the chip. */
  providerResolving?: boolean;
  /** Shown above a ready brief whose section could not be regenerated. */
  regenerateFailure?: BriefRegenerateFailure;
  onGenerate: () => void;
  onClaimActivate: (claimId: string) => void;
  onRegenerateSection: (sectionId: string) => void;
}

const DEFAULT_PROVIDER: BriefProviderInfo = {
  id: 'mock',
  label: providerLabelForId('mock'),
  model: 'mock',
};

const ACK_PANEL_STYLE = {
  margin: '0 8px 10px',
  padding: '10px 12px',
  border: '1px solid var(--line-strong)',
  borderRadius: 'var(--radius-md)',
  background: 'var(--panel-2)',
} as const;

function recordFor(
  state: BriefPaneState,
): { model: string; usage: BriefUsage; attempts: number; failed: boolean } | null {
  if (state.status === 'ready') {
    return {
      model: state.result.model,
      usage: state.result.usage,
      attempts: state.result.attempts,
      failed: false,
    };
  }
  if (state.status === 'failed' && state.model !== undefined) {
    return {
      model: state.model,
      usage: state.usage ?? { inputTokens: 0, outputTokens: 0 },
      attempts: state.attempts ?? 1,
      failed: true,
    };
  }
  return null;
}

const PHASES: readonly BriefGenerationPhase[] = ['prompt', 'model', 'grounding'];

export function BriefPane({
  state,
  modelLabel,
  activeClaimId,
  regeneratingSectionId,
  provider = DEFAULT_PROVIDER,
  providerIssue,
  providerResolving = false,
  regenerateFailure,
  onGenerate,
  onClaimActivate,
  onRegenerateSection,
}: BriefPaneProps) {
  const [ack, setAck] = useState<PrivacyAck>(() => readAck(window.localStorage));
  const [ackOpen, setAckOpen] = useState(false);

  const ready = state.status === 'ready' ? state.result : null;
  const coverageSections = ready === null ? [] : sectionCoverage(ready.brief, ready.anchors);
  const record = recordFor(state);
  const providerModel = effectiveModelLabel(provider.id, provider.model);
  const providerNeedsAck = needsAck(ack, provider.id);
  let claimNumber = 0;

  function requestGenerate(): void {
    if (providerResolving) return;
    if (providerNeedsAck) {
      setAckOpen(true);
      return;
    }
    onGenerate();
  }

  function confirmAck(): void {
    try {
      setAck(writeAck(window.localStorage, provider.id));
    } catch {
      // Consent still applies for this session when storage is blocked.
    }
    setAckOpen(false);
    onGenerate();
  }

  const recordProviderLabel =
    record === null
      ? ''
      : record.model === providerModel
        ? provider.label
        : providerLabelForModel(record.model);
  const recordProviderLine =
    record === null
      ? ''
      : recordProviderLabel === record.model
        ? record.model
        : `${recordProviderLabel}, ${record.model}`;
  const recordMeta =
    record === null
      ? ''
      : record.failed || record.attempts > 1
        ? `${formatTokenUsage(record.usage)}, ${attemptsLabel(record.attempts)}`
        : formatTokenUsage(record.usage);

  return (
    <div className="brief-pane">
      <div className="brief__head">
        <div className="brief__head-row">
          <h2 className="pane-title">Brief</h2>
          <span className="brief-pane__model">{modelLabel}</span>
        </div>

        {record !== null ? (
          <div
            aria-label="Brief provider"
            style={{
              display: 'flex',
              flexWrap: 'wrap',
              alignItems: 'baseline',
              gap: 6,
              marginTop: 2,
              padding: '5px 8px',
              border: '1px solid var(--line)',
              borderRadius: 'var(--radius-md)',
              background: 'var(--panel-2)',
              color: 'var(--muted-2)',
              fontFamily: 'var(--font-sans)',
              fontSize: 12,
              lineHeight: 1.45,
              fontVariantNumeric: 'tabular-nums',
            }}
          >
            <span
              aria-hidden="true"
              style={{
                width: 6,
                height: 6,
                flex: '0 0 6px',
                borderRadius: 1,
                alignSelf: 'center',
                background: record.failed ? 'var(--danger)' : 'var(--accent)',
              }}
            />
            <span className="meta-line">
              <span>{recordProviderLine}</span>
              <span>{recordMeta}</span>
            </span>
          </div>
        ) : null}

        {state.status === 'ready' ? (
          <>
            <CoverageBadge
              coverage={state.result.coverage}
              sections={coverageSections}
              regeneratingSectionId={regeneratingSectionId}
              onRegenerateSection={onRegenerateSection}
            />
            <p className="tldr brief-pane__tldr">{state.result.brief.tldr}</p>
          </>
        ) : null}

        {state.status === 'generating' ? (
          <p className="tldr">Generating a grounded brief…</p>
        ) : null}

        {state.status === 'loading' ? (
          <p className="tldr">Resolving the configured provider…</p>
        ) : null}

        {state.status === 'empty' ? (
          <p className="tldr">
            Claims quote real sentences from this PDF, and every quote is resolved back to its page.
          </p>
        ) : null}

        {state.status === 'failed' ? (
          <p className="tldr">
            The brief could not be generated. No claim is shown without a source.
          </p>
        ) : null}
      </div>

      <div className="brief__scroll">
        {ackOpen ? (
          <div role="group" aria-labelledby="brief-ack-line" style={ACK_PANEL_STYLE}>
            <p className="field__hint" id="brief-ack-line" style={{ margin: 0 }}>
              {ackLineFor(provider.label, providerModel)}
            </p>
            <div className="form-row" style={{ marginTop: 8 }}>
              <button type="button" className="btn btn--primary btn--sm" onClick={confirmAck}>
                Send text and generate
              </button>
              <button type="button" className="btn btn--sm" onClick={() => setAckOpen(false)}>
                Cancel
              </button>
            </div>
          </div>
        ) : null}

        {regenerateFailure === undefined ? null : (
          <div className="brief-failed" role="alert">
            <p className="reader-pane-state__code mono">{regenerateFailure.code}</p>
            <p>{regenerateFailure.reason}</p>
          </div>
        )}

        {state.status === 'empty' ? (
          <div className="brief-empty">
            <h2 className="reader-empty-brief__title">No brief yet</h2>
            <p className="grounding__hint">
              Generate a brief from the detected sections. The offline mock provider quotes real
              sentences, so coverage and click-to-jump can be checked without a model.
            </p>
            <button
              type="button"
              className="btn btn--primary"
              disabled={state.disabledReason !== null || providerResolving}
              title={
                providerResolving
                  ? 'Resolving the configured provider and its key.'
                  : (state.disabledReason ?? undefined)
              }
              onClick={requestGenerate}
            >
              Generate brief
            </button>
            {state.disabledReason === null ? (
              providerIssue !== undefined ? (
                <p className="field__hint" role="status">
                  <span className="meta-line">
                    <span>
                      <strong>{providerIssue.code}</strong>
                    </span>
                    <span>{providerIssue.reason}</span>
                  </span>
                </p>
              ) : (
                <p className="field__hint">
                  {provider.id === 'mock'
                    ? 'Nothing is sent off this machine; the mock provider runs locally, so no cost is incurred.'
                    : `Source text is sent to ${provider.label} only after you confirm.`}
                </p>
              )
            ) : (
              <p className="field__hint">{state.disabledReason}</p>
            )}
          </div>
        ) : null}

        {state.status === 'generating' ? (
          <ol className="brief-phases" aria-label="Generation progress">
            {PHASES.map((phase) => {
              const current = phase === state.phase;
              return (
                <li
                  key={phase}
                  className={current ? 'brief-phase brief-phase--current' : 'brief-phase'}
                  aria-current={current ? 'step' : undefined}
                >
                  <span className="brief-phase__dot" aria-hidden="true" />
                  {phaseText(phase)}
                </li>
              );
            })}
          </ol>
        ) : null}

        {state.status === 'loading' ? (
          <p className="grounding__hint" role="status">
            Reading the configured provider and its stored key. Nothing is sent until both are
            ready.
          </p>
        ) : null}

        {/*
          UX section 16 lists "Error code, retry, switch model, regenerate
          section" for a failed brief. The failed strip carries the code, Retry
          and Switch model; per-section Regenerate stays on the ready sections'
          coverage badge, so a brief that failed outright regains its sections
          through Retry.
        */}
        {state.status === 'failed' ? (
          <div className="brief-failed" role="alert">
            <p className="reader-pane-state__code mono">{state.error.code}</p>
            <p>{errorMessage(state.error)}</p>
            {state.hint === undefined ? null : <p className="field__hint">{state.hint}</p>}
            <div className="form-row">
              <button type="button" className="btn btn--primary" onClick={requestGenerate}>
                Retry
              </button>
              <Link className="btn btn--sm" to="/settings">
                Switch model
              </Link>
            </div>
          </div>
        ) : null}

        {state.status === 'ready' ? (
          <>
            {state.result.brief.sections.map((section) => (
              <div className="brief-section" key={section.sectionId}>
                <h2 className="brief-section__title">{section.sectionId}</h2>
                <p className="brief-section__summary">{section.summary}</p>
                {section.claims.map((claim) => {
                  claimNumber += 1;
                  return (
                    <ClaimRow
                      key={claim.id}
                      claim={claim}
                      number={claimNumber}
                      anchors={anchorsForClaim(state.result.anchors, claim.id)}
                      active={claim.id === activeClaimId}
                      onActivate={onClaimActivate}
                    />
                  );
                })}
              </div>
            ))}

            {state.result.brief.terms.length > 0 || state.result.brief.openQuestions.length > 0 ? (
              <details className="brief-terms">
                <summary>Terms and open questions</summary>
                {state.result.brief.terms.length > 0 ? (
                  <dl className="brief-terms__list">
                    {state.result.brief.terms.map((term) => (
                      <div key={term.term}>
                        <dt>{term.term}</dt>
                        {term.definition === undefined ? null : <dd>{term.definition}</dd>}
                      </div>
                    ))}
                  </dl>
                ) : null}
                {state.result.brief.openQuestions.length > 0 ? (
                  <ul className="brief-terms__questions">
                    {state.result.brief.openQuestions.map((question) => (
                      <li key={question}>{question}</li>
                    ))}
                  </ul>
                ) : null}
              </details>
            ) : null}
          </>
        ) : null}
      </div>
    </div>
  );
}
