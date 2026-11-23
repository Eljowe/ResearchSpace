/**
 * Prompt-size budget for one brief call.
 *
 * A hosted provider has a context window; the prompt, the requested answer and
 * the provider's own framing all have to fit inside it. This module estimates
 * that window in characters and splits the section part between sections so one
 * giant section cannot crowd out the rest.
 *
 * The estimate is deliberately coarse (4 characters per token) and the caller
 * still preflights the assembled prompt; this module owns only the section
 * allocation, not the whole prompt. Pure and synchronous: no provider types, no
 * I/O, no randomness.
 */

import type { Result } from './validate';

/** Coarse token estimate used for budgeting, not for billing. */
export const CHARS_PER_TOKEN = 4;

/**
 * The least a non-empty section gets when the total budget has to be shared.
 * A shorter section keeps its own length instead.
 */
export const SECTION_CHAR_FLOOR = 2_000;

/**
 * Default total section-character budget: eight sections at the old 12,000
 * per-section cap. A provider with a smaller context window lowers it.
 */
export const DEFAULT_TOTAL_CHAR_BUDGET = 96_000;

/**
 * Estimated tokens the instructions, metadata and section headers occupy before
 * any section text. Measured once from `prompts/brief.v4.md` and rounded up; it
 * is an estimate, and the preflight uses the assembled prompt instead.
 */
export const PROMPT_OVERHEAD_TOKENS = 1_500;

/**
 * Coarse token estimate for budgeting: characters divided by
 * `CHARS_PER_TOKEN`, rounded up. Not a billing figure.
 */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}

/**
 * Characters available for section text. With no known context window the
 * shared default applies. Otherwise the answer, the estimated prompt overhead
 * and a small margin are subtracted from the window; a window too small for
 * them yields zero, never a negative budget.
 */
export function totalCharBudget(input: {
  contextTokens?: number;
  maxOutputTokens: number;
}): number {
  const contextTokens = input.contextTokens;
  if (contextTokens === undefined || !Number.isFinite(contextTokens)) {
    return DEFAULT_TOTAL_CHAR_BUDGET;
  }

  const outputTokens =
    Number.isFinite(input.maxOutputTokens) && input.maxOutputTokens > 0 ? input.maxOutputTokens : 0;
  const usableTokens = contextTokens - outputTokens - PROMPT_OVERHEAD_TOKENS;
  return Math.min(
    DEFAULT_TOTAL_CHAR_BUDGET,
    Math.max(0, Math.floor(usableTokens * CHARS_PER_TOKEN)),
  );
}

/** One section's full length, before any cut. */
export interface BudgetSection {
  id: string;
  length: number;
}

/** Why no allocation exists: the floors alone need more than the budget. */
export interface SectionAllocationError {
  kind: 'floor-shortfall';
  /** Sum of the per-section floors that cannot be met. */
  floorTotal: number;
  budget: number;
  /** Number of sections considered, including empty ones. */
  sections: number;
}

export interface AllocateSectionOptions {
  /** Least characters a non-empty section gets; defaults to `SECTION_CHAR_FLOOR`. */
  floor?: number;
  /** Most characters any section gets; absent means no ceiling. */
  ceiling?: number;
}

function nonNegativeInt(value: number): number {
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

/**
 * Split a total character budget between sections.
 *
 * Each section's cap is its length, lowered to the ceiling. If every cap fits
 * the budget, every section gets its cap and nothing is cut. Otherwise the
 * floors are reserved first (a section shorter than the floor gets its length)
 * and the remaining characters are shared in proportion to each section's
 * headroom above its floor; the integer remainder then goes one character at a
 * time to sections still below their cap, in input order. When the floors alone
 * exceed the budget no allocation exists and the shortfall is reported instead.
 *
 * Deterministic: the same sections, budget and options produce the same map, and
 * ties are broken by input order.
 */
export function allocateSectionChars(
  sections: readonly BudgetSection[],
  budget: number,
  options: AllocateSectionOptions = {},
): Result<ReadonlyMap<string, number>, SectionAllocationError> {
  const totalBudget = nonNegativeInt(budget);
  const ceiling =
    options.ceiling === undefined ? Number.POSITIVE_INFINITY : nonNegativeInt(options.ceiling);
  const floor = Math.min(nonNegativeInt(options.floor ?? SECTION_CHAR_FLOOR), ceiling);

  const caps = sections.map((section) => Math.min(nonNegativeInt(section.length), ceiling));
  const floors = caps.map((cap) => Math.min(cap, floor));

  const floorTotal = floors.reduce((sum, value) => sum + value, 0);
  if (floorTotal > totalBudget) {
    return {
      ok: false,
      error: {
        kind: 'floor-shortfall',
        floorTotal,
        budget: totalBudget,
        sections: sections.length,
      },
    };
  }

  const capTotal = caps.reduce((sum, value) => sum + value, 0);
  if (capTotal <= totalBudget) {
    return {
      ok: true,
      value: new Map(sections.map((section, index) => [section.id, caps[index] ?? 0])),
    };
  }

  const slack = caps.map((cap, index) => cap - (floors[index] ?? 0));
  const slackTotal = slack.reduce((sum, value) => sum + value, 0);
  const remaining = totalBudget - floorTotal;
  const allocations = floors.map((value, index) => {
    const share = Math.floor((remaining * (slack[index] ?? 0)) / slackTotal);
    return value + share;
  });

  let leftover = totalBudget - allocations.reduce((sum, value) => sum + value, 0);
  for (let index = 0; index < sections.length && leftover > 0; index += 1) {
    const cap = caps[index] ?? 0;
    const current = allocations[index] ?? 0;
    const take = Math.min(leftover, cap - current);
    allocations[index] = current + take;
    leftover -= take;
  }

  return {
    ok: true,
    value: new Map(sections.map((section, index) => [section.id, allocations[index] ?? 0])),
  };
}
