/**
 * The brief pane for a loaded PDF (TASKS M2-08..M2-10, UX 5.2).
 *
 * Four states around `generateGroundedBrief`: empty (with the reason the
 * action is disabled), generating (prompt -> model -> grounding), ready
 * (claims + coverage) and failed (code + retry). Claim rows and the coverage
 * badge own their own interactions; the reader passes callbacks down.
 *
 * The header chip and the strip above the brief name the record that produced
 * the brief, not the configured provider: a stored mock brief under an OpenAI
 * setting is labelled as the mock and offered a whole-brief re-run. A ready
 * brief stays on screen while that re-run resolves and generates.
 */

import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { anchorsForClaim, sectionCoverage } from '../../lib/brief/coverage';
import { estimateBriefCost } from '../../lib/brief/pricing';
import { briefIssueLines, type BriefValidationError } from '../../lib/brief/validate';
import { errorMessage } from '../../lib/errors';
import { TAG_LIMIT_MESSAGE, TAG_TOO_LONG_MESSAGE } from '../../lib/tags';
import type {
  BriefGenerationPhase,
  BriefPipelineError,
  GroundedBriefReady,
} from '../../services/brief/generate';
import type { BriefUsage } from '../../services/llm/brief';
import type { ProviderId } from '../../services/llm/provider';
import { getSourceTags, setSourceTags } from '../../services/tags';
import {
  ackLineFor,
  attemptsLabel,
  effectiveModelLabel,
  formatTokenUsage,
  needsAck,
  providerLabelForId,
  providersForModel,
  readAck,
  writeAck,
  type PrivacyAck,
} from './briefAckModel';
import {
  briefProvenance,
  briefSectionLabel,
  canUseLocalFallback,
  costEstimateTitle,
  elapsedLabel,
  formatCostEstimate,
  generationStatusLine,
  phaseIndex,
  phaseText,
} from './briefPaneModel';
import {
  BRIEF_KIND_FILTERS,
  briefSkippedNotice,
  briefTruncationNotice,
  emptyFilterMessage,
  filterSections,
  isMockBrief,
  kindCounts,
  overviewFields,
  perSectionActionLabel,
  tagChips,
  type BriefFilterKind,
} from './briefView';
import { ClaimRow } from './ClaimRow';
import { CoverageBadge } from './CoverageBadge';
import { ResizeHandle } from './ResizeHandle';
import { briefTagAction, type BriefTagOutcome } from './briefTagAdd';
import { useBriefHeadSplit } from './useBriefHeadSplit';
import './brief-progress.css';
import './brief-view.css';

export type BriefPaneState =
  | { status: 'empty'; disabledReason: string | null }
  /** The click resolved the provider and its key; nothing has been sent yet. */
  | { status: 'loading' }
  | { status: 'generating'; phase: BriefGenerationPhase }
  | {
      status: 'ready';
      result: GroundedBriefReady;
      /** A restored brief from older text or a former prompt family. */
      outdated?: boolean;
    }
  | {
      status: 'failed';
      error: BriefPipelineError;
      /** Kept from the failed record when the caller still has it. */
      model?: string;
      usage?: BriefUsage;
      attempts?: number;
      /**
       * Validation issues behind the failure, shown as up to three `path:
       * message` lines. Defaults to `error.issues`; they never carry paper text.
       */
      issues?: BriefValidationError[];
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
  /** Model line in the header when no brief record exists yet. */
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
  /** Detected heading per brief section id, used for its label. */
  sectionTitles?: Readonly<Record<string, string>>;
  /**
   * The library row this brief belongs to; absent for a detached file, which
   * then has no library tags to add to and hides the one-click offer.
   */
  sourceId?: string;
  /** Shown above a ready brief whose section could not be regenerated. */
  regenerateFailure?: BriefRegenerateFailure;
  /**
   * True when the brief's stored paper-details fingerprint differs from the
   * paper's current title, authors or year. A notice offers no action of its
   * own: the provenance row's Regenerate already rewrites the brief.
   */
  paperDetailsChanged?: boolean;
  /**
   * True when the shown brief was restored from older text or a former prompt
   * family. It stays readable; section regeneration is disabled so a current
   * section is never merged into the old record, and a whole regenerate is the
   * offered update.
   */
  briefOutdated?: boolean;
  /**
   * True when the brief prompt left references or an appendix out. Neutral
   * copy, like the truncation notice: a deliberate limit, not a failure.
   */
  backMatterExcluded?: boolean;
  onGenerate: () => void;
  /**
   * The explicit section-by-section run, offered only when a limitation notice
   * has something to report. Absent when the reader has no such path.
   */
  onGeneratePerSection?: () => void;
  /**
   * Explicit switch to the local model, offered only when the configured
   * provider has no usable key. Absent when the reader has no local path.
   */
  onUseLocalModel?: () => void;
  onClaimActivate: (claimId: string) => void;
  onRegenerateSection: (sectionId: string) => void;
}

const DEFAULT_PROVIDER: BriefProviderInfo = {
  id: 'mock',
  label: providerLabelForId('mock'),
  model: 'mock',
};

/**
 * The one-click tag offer's local state. It resets when the brief's tag list
 * changes, so a regenerated brief offers the action again.
 */
type TagAddState =
  | { status: 'idle' }
  | { status: 'pending' }
  | { status: 'added'; count: number }
  | { status: 'duplicate' }
  | { status: 'limit' }
  | { status: 'too-long' }
  | { status: 'failed' };

/** Reported by the separator before the head has been measured. */
const BRIEF_HEAD_REST_HEIGHT = 240;

const ACK_PANEL_STYLE = {
  margin: '0 8px 10px',
  padding: '10px 12px',
  border: '1px solid var(--line-strong)',
  borderRadius: 'var(--radius-md)',
  background: 'var(--panel-2)',
} as const;

/** The user's motion preference, read at the moment of the scroll. */
function prefersReducedMotion(): boolean {
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function recordFor(
  state: BriefPaneState,
  ready: GroundedBriefReady | null,
): { model: string; usage: BriefUsage; attempts: number; failed: boolean } | null {
  if (ready !== null) {
    return {
      model: ready.model,
      usage: ready.usage,
      attempts: ready.attempts,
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
  sectionTitles,
  sourceId,
  regenerateFailure,
  paperDetailsChanged = false,
  briefOutdated = false,
  backMatterExcluded = false,
  onGenerate,
  onGeneratePerSection,
  onUseLocalModel,
  onClaimActivate,
  onRegenerateSection,
}: BriefPaneProps) {
  const [ack, setAck] = useState<PrivacyAck>(() => readAck(window.localStorage));
  const [ackOpen, setAckOpen] = useState(false);
  /** Which run the consent panel resumes once the user accepts. */
  const [ackAction, setAckAction] = useState<'generate' | 'per-section'>('generate');
  /**
   * The consent gate is inserted above whatever the scroll container already
   * shows; scrolled down, it used to open off screen with focus left on the
   * Generate button. Opening it scrolls it into view and puts focus on it, so
   * both the sighted and the screen-reader user are taken to the question.
   */
  const ackRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!ackOpen) return undefined;
    const frame = window.requestAnimationFrame(() => {
      const panel = ackRef.current;
      if (panel === null) return;
      panel.scrollIntoView({
        block: 'nearest',
        behavior: prefersReducedMotion() ? 'auto' : 'smooth',
      });
      panel.focus({ preventScroll: true });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [ackOpen]);
  /**
   * The active kind filter. It lasts for the session (UX 5.2), narrows claim
   * rows only, and leaves jump-to-claim, the active claim, the section rail and
   * the coverage badge untouched.
   */
  const [kindFilter, setKindFilter] = useState<BriefFilterKind>('all');
  /**
   * The brief that was ready before a whole-brief re-run. A re-run replaces the
   * pane state, so this keeps the claims on screen while the provider resolves;
   * the strip still names the old record and offers the run. A failure or a
   * different document's empty state clears it, so it never outlives its record.
   */
  const [previousReady, setPreviousReady] = useState<GroundedBriefReady | null>(null);
  /** The Copy details button confirms the write for the current failure. */
  const [detailsCopied, setDetailsCopied] = useState(false);
  /** The one-click tag offer's state; reset below while the tags change. */
  const [tagAdd, setTagAdd] = useState<TagAddState>({ status: 'idle' });

  useEffect(() => {
    if (state.status === 'ready') setPreviousReady(state.result);
    else if (state.status === 'empty' || state.status === 'failed') setPreviousReady(null);
  }, [state]);

  useEffect(() => {
    setDetailsCopied(false);
  }, [state]);

  const busy = state.status === 'loading' || state.status === 'generating';

  /**
   * Elapsed time on the progress line, ticked once a second. `busy` spans the
   * resolve and the generation, so the counter keeps running across the
   * loading -> generating step and only resets when the run ends.
   */
  const [elapsedMs, setElapsedMs] = useState(0);

  useEffect(() => {
    if (!busy) {
      setElapsedMs(0);
      return undefined;
    }
    const startedAt = Date.now();
    setElapsedMs(0);
    const timer = window.setInterval(() => {
      setElapsedMs(Date.now() - startedAt);
    }, 1000);
    return () => window.clearInterval(timer);
  }, [busy]);

  const ready = state.status === 'ready' ? state.result : busy ? previousReady : null;
  /**
   * The summary/claims boundary. The handle's value is the head's height, the
   * pane ABOVE it, so `valueSide="above"` makes a downward drag grow the head
   * and ArrowDown step it taller. The head keeps its natural height until a drag
   * stores one.
   */
  const paneRef = useRef<HTMLDivElement>(null);
  const headSplit = useBriefHeadSplit(paneRef, ready !== null, BRIEF_HEAD_REST_HEIGHT);
  const coverageSections = ready === null ? [] : sectionCoverage(ready.brief, ready.anchors);
  const record = recordFor(state, ready);
  const providerModel = effectiveModelLabel(provider.id, provider.model);
  const providerNeedsAck = needsAck(ack, provider.id);
  const provenance = briefProvenance(record, { label: provider.label, model: providerModel });
  const provenanceLine =
    provenance.model.length === 0 || provenance.model === provenance.label
      ? provenance.label
      : `${provenance.label}, ${provenance.model}`;

  /**
   * The brief@4 view: counts and the filtered sections, plus the at-a-glance
   * fields and tag chips (both empty for a brief@3 record). Claim numbers come
   * from the whole brief so filtering never renumbers a row.
   */
  const counts = kindCounts({ sections: ready?.brief.sections ?? [] });
  const visibleSections = ready === null ? [] : filterSections(ready.brief, kindFilter);
  const visibleBySection = new Map(
    visibleSections.map((section) => [section.sectionId, section] as const),
  );
  const visibleClaimCount = visibleSections.reduce(
    (total, section) => total + section.claims.length,
    0,
  );
  const glanceFields = ready === null ? [] : overviewFields(ready.brief);
  const contribution = glanceFields.find((field) => field.key === 'contribution');
  const glanceDetails = glanceFields.filter((field) => field.key !== 'contribution');
  const tags = ready === null ? [] : tagChips(ready.brief.tags);
  /**
   * A regeneration can change the chips, so a previous "Added" or rejection
   * belongs to the old list and is cleared. The join is the identity: chip
   * objects are rebuilt on every render.
   */
  const tagAddKey = tags.map((chip) => chip.tag).join('\u0000');
  useEffect(() => {
    setTagAdd({ status: 'idle' });
  }, [tagAddKey]);
  const truncationNotice =
    ready === null ? null : briefTruncationNotice(ready.brief, sectionTitles);
  const skippedNotice = ready === null ? null : briefSkippedNotice(ready.brief, sectionTitles);
  /** App-written repair notes (`lib/brief/salvage.ts`); absent on older briefs. */
  const briefWarnings = ready?.brief.warnings ?? [];
  /**
   * The section-by-section run is an offer, not a notice: it appears only when
   * a truncation or skipped notice has something to report, and it names the
   * calls it will spend.
   */
  const limitationCount = (truncationNotice?.count ?? 0) + (skippedNotice?.count ?? 0);
  const perSectionAction =
    ready === null || onGeneratePerSection === undefined || limitationCount === 0
      ? null
      : perSectionActionLabel(ready.brief);
  const mockBrief = ready !== null && isMockBrief(ready.model);
  const liveClaimCount =
    visibleClaimCount === counts.all
      ? `${visibleClaimCount} claim${visibleClaimCount === 1 ? '' : 's'} shown.`
      : `${visibleClaimCount} of ${counts.all} claims shown.`;
  const tagAddLine =
    tagAdd.status === 'added'
      ? `Added ${tagAdd.count} tag${tagAdd.count === 1 ? '' : 's'} to this paper.`
      : tagAdd.status === 'duplicate'
        ? 'These tags are already on this paper.'
        : tagAdd.status === 'limit'
          ? TAG_LIMIT_MESSAGE
          : tagAdd.status === 'too-long'
            ? TAG_TOO_LONG_MESSAGE
            : tagAdd.status === 'failed'
              ? 'The tags could not be added. Try again.'
              : null;
  const tagAddLabel =
    tagAdd.status === 'pending'
      ? 'Adding…'
      : tagAdd.status === 'added'
        ? 'Added'
        : 'Add to library tags';

  const claimNumbers = new Map<string, number>();
  if (ready !== null) {
    let position = 0;
    for (const section of ready.brief.sections) {
      for (const claim of section.claims) {
        position += 1;
        claimNumbers.set(claim.id, position);
      }
    }
  }

  function requestGenerate(): void {
    if (providerResolving) return;
    if (providerNeedsAck) {
      setAckAction('generate');
      setAckOpen(true);
      return;
    }
    onGenerate();
  }

  /**
   * The section-by-section run sends paper text to the same provider, so it
   * goes through the one consent gate as a full generation (UX 5.2). A brief
   * restored from another provider would otherwise reach the network before
   * the acknowledgement.
   */
  function requestPerSection(): void {
    if (providerResolving || onGeneratePerSection === undefined) return;
    if (providerNeedsAck) {
      setAckAction('per-section');
      setAckOpen(true);
      return;
    }
    onGeneratePerSection();
  }

  function confirmAck(): void {
    try {
      setAck(writeAck(window.localStorage, provider.id));
    } catch {
      // Consent still applies for this session when storage is blocked.
    }
    setAckOpen(false);
    if (ackAction === 'per-section' && onGeneratePerSection !== undefined) {
      onGeneratePerSection();
      return;
    }
    onGenerate();
  }

  /**
   * Copy only the validation lines: a path, a rule and a count. No paper text,
   * no quote text and no provider payload ever reaches the clipboard.
   */
  function copyIssueDetails(lines: readonly string[]): void {
    if (lines.length === 0) return;
    try {
      void navigator.clipboard.writeText(lines.join('\n')).then(
        () => setDetailsCopied(true),
        () => setDetailsCopied(false),
      );
    } catch {
      setDetailsCopied(false);
    }
  }

  const recordMeta =
    record === null
      ? ''
      : record.failed || record.attempts > 1
        ? `${formatTokenUsage(record.usage)}, ${attemptsLabel(record.attempts)}`
        : formatTokenUsage(record.usage);

  /**
   * The record's provider, derived from its model id, and the list-price
   * estimate over every attempt's usage. Derived here, never persisted: the
   * stored record keeps its own shape and `cost_usd` stays reserved.
   *
   * More than one provider can serve a model id (OpenAI and OpenCode Go share
   * ids) and a stored row keeps only the model, so the tie-break prefers the
   * configured provider when it serves that id and otherwise takes the first
   * registry match.
   */
  const recordProviders = record === null ? [] : providersForModel(record.model);
  const recordProviderId = recordProviders.includes(provider.id)
    ? provider.id
    : (recordProviders[0] ?? null);
  const cost =
    record === null
      ? null
      : estimateBriefCost({
          provider: recordProviderId,
          model: record.model,
          usage: record.usage,
        });

  const issueLines =
    state.status === 'failed' ? briefIssueLines(state.issues ?? state.error.issues) : [];

  /**
   * Copies every grounded chip to the paper's library tags. The decision is
   * pure and the service normalises as well, so the pane can name a duplicate
   * or the cap without attempting the write.
   */
  async function addBriefTags(): Promise<void> {
    if (sourceId === undefined || tags.length === 0 || tagAdd.status === 'pending') return;

    setTagAdd({ status: 'pending' });
    try {
      const current = await getSourceTags(sourceId);
      const action: BriefTagOutcome = briefTagAction(current.tags, tags);
      if (action.kind === 'duplicate') {
        setTagAdd({ status: 'duplicate' });
        return;
      }
      if (action.kind === 'limit') {
        setTagAdd({ status: 'limit' });
        return;
      }
      if (action.kind === 'too-long') {
        setTagAdd({ status: 'too-long' });
        return;
      }
      await setSourceTags(sourceId, action.tags);
      setTagAdd({ status: 'added', count: action.added.length });
    } catch {
      setTagAdd({ status: 'failed' });
    }
  }

  /**
   * The live status line while a brief is busy, and the elapsed counter beside
   * it. The status text changes only on a phase change; the counter is
   * `aria-hidden` so a screen reader hears the phase once, not every second.
   */
  const progressStatus =
    state.status === 'loading'
      ? 'Resolving the configured provider'
      : state.status === 'generating'
        ? generationStatusLine({
            phase: state.phase,
            label: provider.label,
            model: providerModel,
          })
        : '';

  return (
    <div className="brief-pane" ref={paneRef} style={headSplit.style}>
      <div className="brief__head">
        <div className="brief__head-row">
          <h2 className="pane-title">Brief</h2>
          <span className="brief-pane__model" title={record === null ? modelLabel : provenanceLine}>
            {record === null ? modelLabel : provenanceLine}
          </span>
        </div>

        {/*
          One muted usage line under the header: tokens, attempts and the
          estimated cost of the record. It replaces the boxed provider panel,
          which repeated the provider and model the header already names.
        */}
        {record !== null ? (
          <p className="brief-usage">
            <span className="meta-line">
              <span>{recordMeta}</span>
              {cost !== null ? (
                <span title={costEstimateTitle(cost)}>{formatCostEstimate(cost)}</span>
              ) : null}
            </span>
          </p>
        ) : null}

        {/*
          The restored brief predates the current text or prompt family. It is
          still the record the reader has; the line says so and the provenance
          row's Regenerate is the update. Only one staleness notice is shown: an
          older brief says nothing about the paper's details having changed.
        */}
        {ready !== null && briefOutdated ? (
          <p className="brief-truncation" role="status">
            This brief was written by an older version or from earlier text. Regenerate to update
            it.
          </p>
        ) : null}

        {/*
          The paper's title, authors or year changed in the library after this
          brief was written. `contentHash` does not cover them, so the stored
          brief is still served; this line is the only signal that it no longer
          describes the record. Same neutral treatment as the truncation notice,
          and the provenance row's Regenerate is the fix, so it adds no action.
        */}
        {ready !== null && paperDetailsChanged && !briefOutdated ? (
          <p className="brief-truncation" role="status">
            Paper details changed since this brief was written. Regenerate to update it.
          </p>
        ) : null}

        {/*
          References and appendices were never sent to the model. The detector
          named them and the prompt filter left them out, so the brief covers
          the paper's argument and findings, not its bibliography.
        */}
        {ready !== null && backMatterExcluded ? (
          <p className="brief-truncation" role="status">
            References and appendices are not summarised.
          </p>
        ) : null}

        {/*
          Provenance and the whole-brief re-run, on one compact row. The
          record's model decides staleness, so a mock brief under an OpenAI
          setting is labelled as the mock and offered a run with the configured
          provider. The click still goes through `requestGenerate`, which keeps
          the acknowledgement gate and the click-time resolution.
        */}
        {ready !== null ? (
          <div
            className="brief-stale"
            role={provenance.stale ? 'status' : 'group'}
            aria-label="Brief provenance"
          >
            {provenance.stale ? (
              <span className="brief-stale__copy">Generated with {provenanceLine}</span>
            ) : null}
            {provenance.stale ? (
              <button
                type="button"
                className="btn btn--sm btn--ghost"
                disabled={busy || providerResolving}
                onClick={requestGenerate}
              >
                {busy
                  ? `Running with ${provider.label}…`
                  : `Run with ${provider.label}, ${providerModel}`}
              </button>
            ) : (
              <button
                type="button"
                className="btn btn--sm"
                disabled={busy || providerResolving}
                onClick={requestGenerate}
              >
                {busy ? 'Regenerating brief…' : 'Regenerate brief'}
              </button>
            )}
          </div>
        ) : null}

        {/*
          The brief@4 at-a-glance block and tags. Both are absent on a brief@3
          record, which then shows the TL;DR straight after the meta line.
        */}
        {ready !== null && glanceFields.length > 0 ? (
          <section className="brief-glance" aria-label="At a glance">
            {contribution === undefined ? null : (
              <p className="brief-glance__contribution">{contribution.value}</p>
            )}
            {glanceDetails.length > 0 ? (
              <dl className="brief-glance__list">
                {glanceDetails.map((field) => (
                  <div key={field.key} className="brief-glance__field">
                    <dt>{field.label}</dt>
                    <dd>{field.value}</dd>
                  </div>
                ))}
              </dl>
            ) : null}
          </section>
        ) : null}

        {tags.length > 0 ? (
          <>
            <div className="brief-tags">
              <span className="brief-tags__label">Tags</span>
              <span className="brief-tags__list">
                {tags.map((chip) => (
                  <Link
                    key={chip.tag}
                    to={`/?tag=${encodeURIComponent(chip.tag)}`}
                    className={chip.studyType === null ? 'brief-tag' : 'brief-tag brief-tag--study'}
                    title={
                      chip.studyType === null
                        ? 'Copied from the paper title or abstract.'
                        : 'Study type from the brief overview; a term tag is copied from the title or abstract.'
                    }
                  >
                    {chip.studyType === null ? null : <span className="sr-only">Study type: </span>}
                    {chip.label}
                  </Link>
                ))}
              </span>
              {sourceId === undefined ? null : (
                <button
                  type="button"
                  className="btn btn--sm btn--ghost brief-tags__add"
                  disabled={tagAdd.status === 'pending' || tagAdd.status === 'added'}
                  title="Copies the brief's grounded tags to this paper's library tags."
                  onClick={() => void addBriefTags()}
                >
                  {tagAddLabel}
                </button>
              )}
            </div>
            {tagAddLine === null ? null : (
              <p className="brief-tags__status" role="status" aria-live="polite">
                {tagAddLine}
              </p>
            )}
          </>
        ) : null}

        {ready !== null ? (
          <>
            <CoverageBadge
              coverage={ready.coverage}
              sections={coverageSections}
              regeneratingSectionId={regeneratingSectionId}
              regenerateDisabledReason={
                briefOutdated
                  ? 'This brief was written by an older version or from earlier text. Regenerate the whole brief to update it.'
                  : null
              }
              onRegenerateSection={onRegenerateSection}
            />
            {/*
              The input cap is a limitation, not a failure: neutral copy, no
              amber or danger colour. It sits inside the header so it can never
              reflow the claim list, and only renders when a section was cut.
            */}
            {truncationNotice !== null && truncationNotice.count > 0 ? (
              <p className="brief-truncation" role="status">
                {truncationNotice.line}
              </p>
            ) : null}
            {/*
              A section the per-section runner dropped after two failed
              attempts. Its own sentence, not merged with the truncation notice:
              the two say different things about different sections.
            */}
            {skippedNotice !== null && skippedNotice.count > 0 ? (
              <p className="brief-skipped" role="status">
                {skippedNotice.line}
              </p>
            ) : null}
            {/*
              App-written salvage notes. A brief that survived individual quote
              failures keeps its repaired body and says so here, collapsed so a
              long note never pushes the claims down.
            */}
            {briefWarnings.length > 0 ? (
              <details className="brief-warnings">
                <summary>
                  Some details were adjusted while validating this brief ({briefWarnings.length}{' '}
                  {briefWarnings.length === 1 ? 'note' : 'notes'}).
                </summary>
                <ul className="brief-warnings__list">
                  {briefWarnings.map((line) => (
                    <li key={line}>{line}</li>
                  ))}
                </ul>
              </details>
            ) : null}
            {/*
              The limitation area's action. It sits outside the two status
              regions so hearing the notices once still leaves the button to
              navigate to; secondary styling, no warning colour.
            */}
            {perSectionAction !== null && onGeneratePerSection !== undefined ? (
              <div className="brief-per-section">
                <button
                  type="button"
                  className="btn btn--sm"
                  disabled={busy || providerResolving}
                  onClick={requestPerSection}
                >
                  {perSectionAction.label}
                </button>
              </div>
            ) : null}
            <p className="tldr brief-pane__tldr">{ready.brief.tldr}</p>
          </>
        ) : null}

        {busy ? (
          <div className="brief-progress">
            <div className="brief-progress__track" aria-hidden="true">
              <span className="brief-progress__fill" />
            </div>
            <p className="brief-progress__line">
              <span
                className="brief-progress__status"
                role={state.status === 'generating' ? 'status' : undefined}
              >
                {progressStatus}
              </span>
              <span className="brief-progress__elapsed" aria-hidden="true">
                {elapsedLabel(elapsedMs)}
              </span>
            </p>
          </div>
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

      {headSplit.enabled ? (
        <ResizeHandle
          orientation="horizontal"
          // The value is the head's height, the pane above the handle.
          valueSide="above"
          className="resize-handle--brief-head"
          label="Resize brief summary"
          value={headSplit.value}
          min={headSplit.min}
          max={headSplit.max}
          onChange={headSplit.onChange}
          onCommit={headSplit.onCommit}
        />
      ) : null}

      <div className="brief__scroll">
        {ackOpen ? (
          <>
            <p className="sr-only" role="status">
              Consent is required before this paper&apos;s text is sent to {provider.label}.
            </p>
            <div
              ref={ackRef}
              // Focused programmatically when it opens; the label is the line a
              // screen reader reads on arrival.
              role="group"
              aria-labelledby="brief-ack-line"
              tabIndex={-1}
              style={ACK_PANEL_STYLE}
            >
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
          </>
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
                <>
                  <p className="field__hint" role="status">
                    <span className="meta-line">
                      <span>
                        <strong>{providerIssue.code}</strong>
                      </span>
                      <span>{providerIssue.reason}</span>
                    </span>
                  </p>
                  {canUseLocalFallback(providerIssue.code) && onUseLocalModel !== undefined ? (
                    <>
                      <button type="button" className="btn btn--sm" onClick={onUseLocalModel}>
                        Use local model instead
                      </button>
                      <p className="field__hint">
                        Runs on this machine. If it is not set up yet, Settings opens the setup.
                      </p>
                    </>
                  ) : null}
                </>
              ) : (
                <p className="field__hint">
                  {provider.id === 'mock'
                    ? 'Nothing is sent off this machine; the mock provider runs locally, so no cost is incurred.'
                    : provider.id === 'ollama'
                      ? 'Runs on this machine via Ollama; no text leaves this computer.'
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
            {PHASES.map((phase, index) => {
              const current = phase === state.phase;
              const done = index < phaseIndex(state.phase);
              return (
                <li
                  key={phase}
                  className={
                    current
                      ? 'brief-phase brief-phase--current'
                      : done
                        ? 'brief-phase brief-phase--done'
                        : 'brief-phase'
                  }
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
            <p>
              {state.error.code === 'E_LLM_BUDGET'
                ? state.error.message
                : errorMessage(state.error)}
            </p>
            {issueLines.length > 0 ? (
              <div className="brief-failed__issues" role="alert">
                <ul className="brief-failed__issues-list">
                  {issueLines.map((line, index) => (
                    <li key={`${index}:${line}`}>{line}</li>
                  ))}
                </ul>
                <button
                  type="button"
                  className="btn btn--sm"
                  onClick={() => copyIssueDetails(issueLines)}
                >
                  {detailsCopied ? 'Copied' : 'Copy details'}
                </button>
              </div>
            ) : null}
            {state.hint === undefined ? null : <p className="field__hint">{state.hint}</p>}
            <div className="form-row">
              <button type="button" className="btn btn--primary" onClick={requestGenerate}>
                Retry
              </button>
              {canUseLocalFallback(state.error.code) && onUseLocalModel !== undefined ? (
                <button type="button" className="btn btn--sm" onClick={onUseLocalModel}>
                  Use local model instead
                </button>
              ) : null}
              <Link className="btn btn--sm" to="/settings">
                Switch model
              </Link>
            </div>
            {canUseLocalFallback(state.error.code) && onUseLocalModel !== undefined ? (
              <p className="field__hint">
                Runs on this machine. If it is not set up yet, Settings opens the setup.
              </p>
            ) : null}
          </div>
        ) : null}

        {ready !== null ? (
          <>
            {/*
              The kind filter. Every section that still has a matching claim
              keeps its heading and summary; a section losing all of them is
              hidden. Jump-to-claim and the active row keep working because
              claim numbers and ids come from the whole brief.
            */}
            <div className="brief-filter" role="group" aria-label="Filter claims by kind">
              {BRIEF_KIND_FILTERS.map((filter) => {
                const pressed = kindFilter === filter.id;
                return (
                  <button
                    key={filter.id}
                    type="button"
                    className={
                      pressed
                        ? 'chip chip--active brief-filter__button'
                        : 'chip brief-filter__button'
                    }
                    aria-pressed={pressed}
                    onClick={() => setKindFilter(filter.id)}
                  >
                    {filter.label}
                    <span className="brief-filter__count">{counts[filter.id]}</span>
                  </button>
                );
              })}
            </div>
            <p className="sr-only" role="status" aria-live="polite">
              {liveClaimCount}
            </p>

            {mockBrief ? (
              <p className="brief-mock-note">
                Mock provider: these claims are sentences extracted from the PDF, not a model
                summary.
              </p>
            ) : null}

            {visibleClaimCount === 0 ? (
              <p className="brief-filter__empty">{emptyFilterMessage(kindFilter)}</p>
            ) : null}

            {ready.brief.sections.map((section, sectionIndex) => {
              const visible = visibleBySection.get(section.sectionId);
              if (visible === undefined) return null;
              return (
                <div className="brief-section" key={section.sectionId}>
                  <h2 className="brief-section__title">
                    {briefSectionLabel(section.sectionId, sectionTitles, sectionIndex)}
                  </h2>
                  <p className="brief-section__summary">{section.summary}</p>
                  {visible.claims.map((claim) => (
                    <ClaimRow
                      key={claim.id}
                      claim={claim}
                      number={claimNumbers.get(claim.id) ?? 0}
                      anchors={anchorsForClaim(ready.anchors, claim.id)}
                      active={claim.id === activeClaimId}
                      onActivate={onClaimActivate}
                    />
                  ))}
                </div>
              );
            })}

            {ready.brief.terms.length > 0 || ready.brief.openQuestions.length > 0 ? (
              <details className="brief-terms">
                <summary>Terms and open questions</summary>
                {ready.brief.terms.length > 0 ? (
                  <dl className="brief-terms__list">
                    {ready.brief.terms.map((term) => (
                      <div key={term.term}>
                        <dt>{term.term}</dt>
                        {term.definition === undefined ? null : <dd>{term.definition}</dd>}
                      </div>
                    ))}
                  </dl>
                ) : null}
                {ready.brief.openQuestions.length > 0 ? (
                  <ul className="brief-terms__questions">
                    {ready.brief.openQuestions.map((question) => (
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
