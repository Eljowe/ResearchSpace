/**
 * Brief pane presentation model (TASKS M2-08..M2-10).
 *
 * Pure and synchronous: empty-state reasons, generation phase copy and the
 * claim quote helpers. The components stay thin and every branching rule here
 * has a table-driven unit test.
 */

import { PRICING_AS_OF, type CostEstimate } from '../../lib/brief/pricing';
import type { BriefGenerationPhase } from '../../services/brief/generate';
import type { BriefProviderResolution } from '../../services/llm/selection';
import { providerLabelForModel } from './briefAckModel';

export interface GenerateAvailability {
  /** A PDF has been opened in the reader. */
  hasPdf: boolean;
  /** Text extraction produced a document to ground against. */
  hasExtraction: boolean;
  /** Top-level, non-reference sections available as prompt sections. */
  sectionCount: number;
  /** The open PDF is a locally picked file, not a paper in the library. */
  detached?: boolean;
}

/**
 * Why "Generate brief" is disabled, or null when it may run. The first missing
 * prerequisite wins, so the copy never blames the wrong step.
 */
export function generateDisabledReason(input: GenerateAvailability): string | null {
  if (input.detached === true) {
    return 'This PDF is not in your library. Import it before generating a brief.';
  }
  if (!input.hasPdf) return 'Open a PDF to generate a grounded brief from its sections.';
  if (!input.hasExtraction) {
    return 'Text extraction failed for this PDF, so there is no text to ground claims against.';
  }
  if (input.sectionCount === 0) {
    return 'No top-level sections were detected, so there is nothing to summarise.';
  }
  return null;
}

/**
 * Label for one brief section: the detected heading text when the reader knows
 * it, otherwise a numbered fallback in section order. Brief ids are internal
 * (`s1`, `s2`), so they are never shown to the reader.
 */
export function briefSectionLabel(
  sectionId: string,
  titles: Readonly<Record<string, string>> | undefined,
  index: number,
): string {
  const title = titles?.[sectionId]?.trim();
  if (title !== undefined && title.length > 0) return title;
  return `Section ${index + 1}`;
}

export interface BriefPromptTitleInput {
  /** The route-matched library title, or null when the row is missing. */
  overviewTitle: string | null;
  /** True when the open PDF is a locally picked file, not the routed paper. */
  detached: boolean;
  /** The open file's name; the honest fallback. */
  fileName: string;
}

/**
 * The title the brief prompt names the paper by. A filename would weaken the
 * overview, the tags and the grounding check, so the route-matched library
 * title wins whenever there is one. A detached file is not that paper, and a
 * missing row has no title, so both fall back to the file name. The UI title is
 * separate and unaffected.
 */
export function briefPromptTitle(input: BriefPromptTitleInput): string {
  if (input.detached) return input.fileName;
  const title = input.overviewTitle?.trim();
  return title !== undefined && title.length > 0 ? title : input.fileName;
}

const PHASE_TEXT: Record<BriefGenerationPhase, string> = {
  prompt: 'Building the prompt from the detected sections',
  model: 'Asking the provider for a grounded brief',
  grounding: 'Resolving every quote against the PDF text',
};

/** One line of progress copy per pipeline phase. */
export function phaseText(phase: BriefGenerationPhase): string {
  return PHASE_TEXT[phase];
}

const PHASE_INDEX: Record<BriefGenerationPhase, number> = {
  prompt: 0,
  model: 1,
  grounding: 2,
};

/**
 * Zero-based position of a phase, so a progress list can tell finished steps
 * from the active one. The pipeline order is prompt, model, grounding.
 */
export function phaseIndex(phase: BriefGenerationPhase): number {
  return PHASE_INDEX[phase];
}

const PHASE_STEP: Record<BriefGenerationPhase, string> = {
  prompt: 'Preparing sections',
  model: 'Waiting for the model',
  grounding: 'Validating quotes',
};

/**
 * The `role="status"` line while a brief generates: one phase of work, named
 * only while the model is actually working. It changes on a phase change and
 * never on the one-second tick, so a screen reader is not re-announced every
 * second. The elapsed counter beside it is presentational.
 */
export function generationStatusLine(input: {
  phase: BriefGenerationPhase;
  /** Provider display label, e.g. `OpenAI`. */
  label: string;
  /** Effective model id, e.g. `gpt-6-luna`. */
  model: string;
}): string {
  if (input.phase !== 'model') return PHASE_STEP[input.phase];
  const label = input.label.trim();
  const model = input.model.trim();
  if (model.length === 0 || model === label) return `Asking ${label}`;
  return `Asking ${label}, ${model}`;
}

/**
 * A compact elapsed time for the progress line: whole seconds under a minute,
 * then minutes and zero-padded seconds (`1 m 05 s`). Negative, NaN and
 * infinite input clamp to `0 s`, so a bad clock cannot print `NaN`.
 */
export function elapsedLabel(ms: number): string {
  const totalSeconds = Number.isFinite(ms) ? Math.max(0, Math.floor(ms / 1000)) : 0;
  if (totalSeconds < 60) return `${totalSeconds} s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes} m ${String(seconds).padStart(2, '0')} s`;
}

/**
 * The header line naming what a Generate/Regenerate click will actually call.
 * It comes from the same resolution generation uses, so the chip cannot claim
 * a provider the pipeline will not reach. An unavailable provider shows the
 * actionable failure copy instead of a provider label.
 */
export function providerChipLabel(resolution: BriefProviderResolution | null): string {
  if (resolution === null) return 'Resolving provider…';
  if (resolution.kind === 'mock') return 'mock, document mode';
  if (resolution.kind === 'provider') return `${resolution.label}, ${resolution.model}`;
  return resolution.reason;
}

/**
 * True only for a missing or unusable key: the one provider failure the reader
 * may offer an explicit switch to the local model for. Any other code is a
 * configuration or validation problem that a provider switch would hide.
 */
export function canUseLocalFallback(code: string | undefined): boolean {
  return code === 'E_LLM_AUTH';
}

export interface BriefProvenance {
  /** Who produced the shown brief; the configured provider when none is shown. */
  label: string;
  /** The model that produced it, or the configured model; empty when unknown. */
  model: string;
  /** True when a stored record names a model other than the configured one. */
  stale: boolean;
}

export interface BriefProvenanceConfig {
  /** Display label of the provider a new run would call. */
  label: string;
  /** Effective model a new run would call. */
  model: string;
}

/**
 * What the shown brief was produced by, not what the settings would call now.
 * A record with a model that differs from the configured one is stale: the
 * chip still names the record, and the pane offers a run with the configured
 * provider. A record without a model is unknown, never stale.
 */
export function briefProvenance(
  record: { model: string } | null,
  configured: BriefProvenanceConfig,
): BriefProvenance {
  const configuredModel = configured.model.trim();
  if (record === null) {
    return { label: configured.label, model: configuredModel, stale: false };
  }

  const model = record.model.trim();
  const label =
    model.length > 0 && model === configuredModel ? configured.label : providerLabelForModel(model);
  return { label, model, stale: model.length > 0 && model !== configuredModel };
}

/**
 * A dollar amount for one brief: `$0.00` for zero and unusable input,
 * `< $0.001` under a tenth of a cent, three decimals under a dollar and two
 * with thousands grouping above it. Negative and non-finite input is treated
 * as no cost, so a bad record never prints `$-0.00` or `NaN`.
 */
export function formatCostUsd(usd: number): string {
  if (!Number.isFinite(usd) || usd <= 0) return '$0.00';
  if (usd < 0.001) return '< $0.001';
  if (usd < 1) return `$${usd.toFixed(3)}`;

  const [whole = '0', fraction = '00'] = usd.toFixed(2).split('.');
  return `$${whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',')}.${fraction}`;
}

/**
 * The meta-line cost segment. Only a known price carries a figure; a local
 * model is free, OpenCode Go is a subscription, and an unlisted model says so
 * instead of guessing.
 */
export function formatCostEstimate(estimate: CostEstimate): string {
  switch (estimate.kind) {
    case 'known':
      return `~${formatCostUsd(estimate.usd)}`;
    case 'local':
      return 'free (local)';
    case 'subscription':
      return 'included in subscription';
    case 'unknown':
      return 'price not listed';
  }
}

/** Hover text for the cost segment: the price basis, or why there is none. */
export function costEstimateTitle(estimate: CostEstimate): string {
  switch (estimate.kind) {
    case 'known':
      return `Estimated list price: $${estimate.price.inputPerMillionUsd.toFixed(2)}/M input, $${estimate.price.outputPerMillionUsd.toFixed(2)}/M output (as of ${PRICING_AS_OF}). Actual billing may differ.`;
    case 'local':
      return 'Runs on this machine; no API charge.';
    case 'subscription':
      return 'Included in the OpenCode Go subscription; no per-token charge.';
    case 'unknown':
      return 'No list price is known for this model, so a cost cannot be estimated.';
  }
}
