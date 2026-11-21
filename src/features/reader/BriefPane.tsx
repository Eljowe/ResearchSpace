/**
 * The brief pane for a loaded PDF (TASKS M2-08..M2-10, UX 5.2).
 *
 * Four states around `generateGroundedBrief`: empty (with the reason the
 * action is disabled), generating (prompt -> model -> grounding), ready
 * (claims + coverage) and failed (code + retry). Claim rows and the coverage
 * badge own their own interactions; the reader passes callbacks down.
 */

import { anchorsForClaim, sectionCoverage } from '../../lib/brief/coverage';
import type {
  BriefGenerationPhase,
  BriefPipelineError,
  GroundedBriefReady,
} from '../../services/brief/generate';
import { phaseText } from './briefPaneModel';
import { ClaimRow } from './ClaimRow';
import { CoverageBadge } from './CoverageBadge';

export type BriefPaneState =
  | { status: 'empty'; disabledReason: string | null }
  | { status: 'generating'; phase: BriefGenerationPhase }
  | { status: 'ready'; result: GroundedBriefReady }
  | { status: 'failed'; error: BriefPipelineError };

export interface BriefPaneProps {
  state: BriefPaneState;
  /** Small model line in the header, e.g. `mock · document mode`. */
  modelLabel: string;
  activeClaimId: string | null;
  regeneratingSectionId: string | null;
  onGenerate: () => void;
  onClaimActivate: (claimId: string) => void;
  onRegenerateSection: (sectionId: string) => void;
}

const PHASES: readonly BriefGenerationPhase[] = ['prompt', 'model', 'grounding'];

export function BriefPane({
  state,
  modelLabel,
  activeClaimId,
  regeneratingSectionId,
  onGenerate,
  onClaimActivate,
  onRegenerateSection,
}: BriefPaneProps) {
  const ready = state.status === 'ready' ? state.result : null;
  const coverageSections = ready === null ? [] : sectionCoverage(ready.brief, ready.anchors);
  let claimNumber = 0;

  return (
    <div className="brief-pane">
      <div className="brief__head">
        <div className="brief__head-row">
          <span className="eyebrow">Brief</span>
          <span className="brief-pane__model">{modelLabel}</span>
        </div>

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
              disabled={state.disabledReason !== null}
              title={state.disabledReason ?? undefined}
              onClick={onGenerate}
            >
              Generate brief
            </button>
            {state.disabledReason === null ? (
              <p className="field__hint">
                Nothing is sent off this machine; the mock provider runs locally, so no cost is
                incurred.
              </p>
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

        {state.status === 'failed' ? (
          <div className="brief-failed" role="alert">
            <p className="reader-pane-state__code mono">{state.error.code}</p>
            <p>{state.error.message}</p>
            <button type="button" className="btn btn--primary" onClick={onGenerate}>
              Retry
            </button>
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
