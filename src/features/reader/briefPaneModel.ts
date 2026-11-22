/**
 * Brief pane presentation model (TASKS M2-08..M2-10).
 *
 * Pure and synchronous: empty-state reasons, generation phase copy and the
 * quote list the hover peek shows. The components stay thin and every
 * branching rule here has a table-driven unit test.
 */

import type { AnchorMethod } from '../../lib/anchor/types';
import type { ClaimAnchor } from '../../lib/brief/coverage';
import type { Claim } from '../../lib/brief/schema';
import type { BriefGenerationPhase } from '../../services/brief/generate';
import type { BriefProviderResolution } from '../../services/llm/selection';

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

export interface PeekQuote {
  /** Index inside `claim.quotes`; also the quote superscript on the row. */
  index: number;
  text: string;
  page: number | null;
  method: AnchorMethod;
  confidence: number;
}

/**
 * Pair a claim's quotes with their anchors for the peek. A quote with no
 * anchor (or an orphan row) becomes `orphan` with no page, so the peek can say
 * "not found" instead of inventing one.
 */
export function peekQuotesFor(claim: Claim, anchors: readonly ClaimAnchor[]): PeekQuote[] {
  const byIndex = new Map<number, ClaimAnchor>();
  for (const anchor of anchors) {
    if (anchor.claimId === claim.id) byIndex.set(anchor.quoteIndex, anchor);
  }

  return claim.quotes.map((quote, index) => {
    const anchor = byIndex.get(index);
    return {
      index,
      text: quote.text,
      page: anchor === undefined ? (quote.page ?? null) : anchor.page,
      method: anchor?.method ?? 'orphan',
      confidence: anchor?.confidence ?? 0,
    };
  });
}

/**
 * Method badge text for the peek: `exact match`, `fuzzy 0.92`, `context 0.75`
 * or `not found`. Fuzzy confidence is shown to two decimals, matching UX 6.
 */
export function methodLabel(method: AnchorMethod, confidence: number): string {
  if (method === 'exact') return 'exact match';
  if (method === 'orphan') return 'not found';
  const score = Number.isFinite(confidence) ? Math.min(1, Math.max(0, confidence)) : 0;
  return `${method} ${score.toFixed(2)}`;
}
