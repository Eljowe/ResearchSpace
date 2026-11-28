/**
 * Monthly spend and budget verdicts.
 *
 * `brief_usage_month` reports stored token usage per provider and model; this
 * module turns that into an estimated dollar spend with the same list-price
 * table the brief pane uses, and decides whether the configured budget allows
 * another run.
 *
 * Only metered rows count: a local (mock, Ollama) or subscription (OpenCode Go)
 * run is never a per-token charge, so its tokens are skipped rather than priced
 * against a model id that may also be sold elsewhere. A row with no provider
 * (stored before the provider column existed) is priced by model as before.
 *
 * The estimate is deliberately conservative in one direction only: a metered
 * model with no listed price contributes zero dollars but still counts as a
 * call. Nothing here invents a price for an unknown model, and nothing persists
 * the result.
 *
 * Pure and synchronous: no I/O, no React, no provider types.
 */

import { modelPriceFor, providerBillingFor } from './pricing';

export interface ModelMonthUsageLike {
  /** Provider id; `null` for a brief stored before the column existed. */
  provider?: string | null;
  model: string;
  calls: number;
  inputTokens: number;
  outputTokens: number;
}

export interface MonthUsageLike {
  /** `YYYY-MM`, UTC. */
  month: string;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  models: readonly ModelMonthUsageLike[];
}

export interface SpendEstimate {
  /** Estimated list-price spend in USD; unpriced models contribute zero. */
  usd: number;
  /** Briefs that consumed tokens this month, as reported by the command. */
  calls: number;
  /** How many models had a listed price. */
  pricedModels: number;
  /** Model ids with no list price; their tokens cost zero in this estimate. */
  unpricedModels: readonly string[];
}

export type BudgetVerdict =
  | {
      status: 'allowed';
      /** True when the budget is zero and no check applies. */
      unlimited: boolean;
      spendUsd: number;
      budgetUsd: number;
    }
  | {
      status: 'exceeded';
      spendUsd: number;
      budgetUsd: number;
      /** The exact sentence the brief pane shows. */
      message: string;
    };

/** Negative, NaN and infinite token counts clamp to zero. */
function tokenCount(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : 0;
}

/** A non-negative call count, rounded; unusable input reports zero. */
function callCount(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.round(value);
}

/**
 * Estimated spend for one month of usage.
 *
 * Local and subscription rows are skipped entirely: their provider, not their
 * model id, decides that no per-token charge applies. A metered model the table
 * does not know is reported in `unpricedModels` and adds nothing to `usd`.
 * Calls are never dropped: a run with an unknown model still counts.
 */
export function estimateMonthlySpend(usage: MonthUsageLike): SpendEstimate {
  let usd = 0;
  let pricedModels = 0;
  const unpricedModels: string[] = [];

  for (const row of usage.models) {
    if (providerBillingFor(row.provider) !== 'metered') {
      continue;
    }

    const price = modelPriceFor(row.model);
    if (price === null) {
      unpricedModels.push(row.model);
      continue;
    }

    pricedModels += 1;
    usd +=
      (tokenCount(row.inputTokens) / 1_000_000) * price.inputPerMillionUsd +
      (tokenCount(row.outputTokens) / 1_000_000) * price.outputPerMillionUsd;
  }

  return {
    usd,
    calls: callCount(usage.calls),
    pricedModels,
    unpricedModels,
  };
}

/** Two-decimal dollars with thousands grouping; bad input reads `$0.00`. */
export function formatBudgetUsd(usd: number): string {
  const safe = Number.isFinite(usd) && usd > 0 ? usd : 0;
  const [whole = '0', fraction = '00'] = safe.toFixed(2).split('.');
  return `$${whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',')}.${fraction}`;
}

/**
 * The budget rule: `0` means no limit; otherwise a run is refused when the
 * estimated spend has reached the budget, so the budget can never be exceeded.
 * At-the-limit is refused, not allowed, and the sentence carries both numbers so
 * the user can decide to raise the budget or wait for next month.
 */
export function evaluateMonthlyBudget(input: {
  budgetUsd: number;
  usage: MonthUsageLike;
}): BudgetVerdict {
  const budgetUsd = Number.isFinite(input.budgetUsd) && input.budgetUsd > 0 ? input.budgetUsd : 0;
  const spendUsd = estimateMonthlySpend(input.usage).usd;

  if (budgetUsd === 0) {
    return { status: 'allowed', unlimited: true, spendUsd, budgetUsd };
  }
  if (spendUsd >= budgetUsd) {
    return {
      status: 'exceeded',
      spendUsd,
      budgetUsd,
      message: `Monthly budget reached (${formatBudgetUsd(spendUsd)} of ${formatBudgetUsd(budgetUsd)}). Raise it in Settings, or wait until next month.`,
    };
  }

  return { status: 'allowed', unlimited: false, spendUsd, budgetUsd };
}
