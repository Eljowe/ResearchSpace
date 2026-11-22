/**
 * Brief pane presentation model (TASKS M2-08..M2-10).
 *
 * Pure and synchronous: empty-state reasons, generation phase copy and the
 * claim quote helpers. The components stay thin and every branching rule here
 * has a table-driven unit test.
 */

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
}

/**
 * Why "Generate brief" is disabled, or null when it may run. The first missing
 * prerequisite wins, so the copy never blames the wrong step.
 */
export function generateDisabledReason(input: GenerateAvailability): string | null {
  if (!input.hasPdf) return 'Open a PDF to generate a grounded brief from its sections.';
  if (!input.hasExtraction) {
    return 'Text extraction failed for this PDF, so there is no text to ground claims against.';
  }
  if (input.sectionCount === 0) {
    return 'No top-level sections were detected, so there is nothing to summarise.';
  }
  return null;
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
