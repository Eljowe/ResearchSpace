/**
 * List-price estimates for a stored brief's token usage.
 *
 * The number shown beside the tokens is derived on read from the recorded
 * usage and a hand-written price table; it is never persisted. `cost_usd` on
 * the brief row stays reserved for a later totals feature. The list prices are
 * the vendor's published input/output rates per one million tokens as of
 * `PRICING_AS_OF`. Deprecated model ids are kept in the table so a brief stored
 * before its model retired still estimates.
 *
 * Cached-input, 30-minute and 12-hour write rates are not modelled, so the
 * estimate is the plain input/output rate: an estimate, not a bill. Actual
 * billing may differ.
 *
 * Subscriptions and local models have no per-token price. OpenCode Go is a
 * subscription (see the transport comment), so every model behind it is
 * "included" even when its model id is also sold per token elsewhere. Mock and
 * Ollama run on this machine: no API charge.
 *
 * Pure and synchronous: no I/O, no React, no provider types.
 */

export const PRICING_AS_OF = '2026-12-11';

export interface ModelPrice {
  inputPerMillionUsd: number;
  outputPerMillionUsd: number;
}

/** Known list prices, USD per 1M tokens. A model missing here is unpriceable. */
export const MODEL_PRICES: Readonly<Record<string, ModelPrice>> = {
  'claude-haiku-5-5': { inputPerMillionUsd: 0.1, outputPerMillionUsd: 0.5 },
  'claude-sonnet-5-5': { inputPerMillionUsd: 2, outputPerMillionUsd: 10 },
  'claude-sonnet-4-6': { inputPerMillionUsd: 3, outputPerMillionUsd: 15 },
  'claude-haiku-4-5': { inputPerMillionUsd: 0.8, outputPerMillionUsd: 4 },
  'gpt-6.2-astra': { inputPerMillionUsd: 8, outputPerMillionUsd: 40 },
  'gpt-6.2-sol': { inputPerMillionUsd: 2, outputPerMillionUsd: 10 },
  'gpt-6-astra': { inputPerMillionUsd: 10, outputPerMillionUsd: 50 },
  'gpt-6.1-sol': { inputPerMillionUsd: 2, outputPerMillionUsd: 10 },
  'gpt-6.1-terra': { inputPerMillionUsd: 1, outputPerMillionUsd: 5 },
  'gpt-6-luna': { inputPerMillionUsd: 0.1, outputPerMillionUsd: 0.5 },
  'gpt-6-sol': { inputPerMillionUsd: 2, outputPerMillionUsd: 10 },
  'gpt-5.6-sol': { inputPerMillionUsd: 4, outputPerMillionUsd: 20 },
  'gpt-5.6-terra': { inputPerMillionUsd: 2, outputPerMillionUsd: 12 },
  'gpt-5.6-luna': { inputPerMillionUsd: 0.2, outputPerMillionUsd: 1.2 },
  'gpt-5.5': { inputPerMillionUsd: 5, outputPerMillionUsd: 30 },
  'gpt-5.5-pro': { inputPerMillionUsd: 30, outputPerMillionUsd: 180 },
  'gpt-5.4': { inputPerMillionUsd: 2.5, outputPerMillionUsd: 15 },
  'gpt-5.4-pro': { inputPerMillionUsd: 30, outputPerMillionUsd: 180 },
  'gpt-5.4-mini': { inputPerMillionUsd: 0.75, outputPerMillionUsd: 4.5 },
  'gpt-5.4-nano': { inputPerMillionUsd: 0.2, outputPerMillionUsd: 1.25 },
  'gpt-5.2': { inputPerMillionUsd: 1.75, outputPerMillionUsd: 14 },
  'gpt-5.2-pro': { inputPerMillionUsd: 21, outputPerMillionUsd: 168 },
  'gpt-5.1': { inputPerMillionUsd: 1.25, outputPerMillionUsd: 10 },
  'gpt-5': { inputPerMillionUsd: 1.25, outputPerMillionUsd: 10 },
  'gpt-5-mini': { inputPerMillionUsd: 0.25, outputPerMillionUsd: 2 },
  'gpt-5-nano': { inputPerMillionUsd: 0.05, outputPerMillionUsd: 0.4 },
  'gpt-5-pro': { inputPerMillionUsd: 15, outputPerMillionUsd: 120 },
  'gpt-4.1': { inputPerMillionUsd: 2, outputPerMillionUsd: 8 },
  'gpt-4.1-mini': { inputPerMillionUsd: 0.4, outputPerMillionUsd: 1.6 },
  'gpt-4o': { inputPerMillionUsd: 2.5, outputPerMillionUsd: 10 },
  'gpt-4o-mini': { inputPerMillionUsd: 0.15, outputPerMillionUsd: 0.6 },
  o3: { inputPerMillionUsd: 2, outputPerMillionUsd: 8 },
  'o3-pro': { inputPerMillionUsd: 20, outputPerMillionUsd: 80 },
  'gemini-3.5-flash-lite': { inputPerMillionUsd: 0.3, outputPerMillionUsd: 2.5 },
  'gemini-3.8-flash': { inputPerMillionUsd: 0.75, outputPerMillionUsd: 3.75 },
  'gemini-2.5-flash': { inputPerMillionUsd: 0.3, outputPerMillionUsd: 2.5 },
  'gemini-2.5-pro': { inputPerMillionUsd: 1.25, outputPerMillionUsd: 10 },
};

export type CostEstimate =
  | {
      kind: 'known';
      usd: number;
      inputUsd: number;
      outputUsd: number;
      price: ModelPrice;
    }
  | { kind: 'local' }
  | { kind: 'subscription' }
  | { kind: 'unknown' };

/**
 * How a provider bills a run: mock and Ollama are local, OpenCode Go is a
 * subscription, and everything else is metered per token (or unpriced when the
 * model is not in the table). The budget uses this to skip non-billed rows.
 */
export type ProviderBilling = 'local' | 'subscription' | 'metered';

/** The billing model a provider id implies; an unknown id is metered. */
export function providerBillingFor(provider: string | null | undefined): ProviderBilling {
  const token = (provider ?? '').trim().toLowerCase();
  if (token === 'mock' || token === 'ollama') return 'local';
  if (token === 'opencode') return 'subscription';
  return 'metered';
}

/** The list price for a model id, or null when the model is not in the table. */
export function modelPriceFor(model: string): ModelPrice | null {
  const token = model.trim();
  if (token.length === 0) return null;
  return MODEL_PRICES[token] ?? null;
}

/**
 * Negative, NaN and infinite token counts clamp to zero, so a bad stored
 * record cannot print a negative cost.
 */
function tokenCount(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : 0;
}

/**
 * The cost estimate for one brief record.
 *
 * The provider decides the billing model first: `mock` and `ollama` are local,
 * `opencode` is a subscription regardless of the model id. Otherwise the cost
 * comes from the model's listed price; a model the table does not know is
 * `unknown` rather than a made-up number. Usage sums every attempt, so a
 * retried brief includes the failed call.
 */
export function estimateBriefCost(input: {
  provider: string | null | undefined;
  model: string;
  usage: { inputTokens: number; outputTokens: number };
}): CostEstimate {
  const billing = providerBillingFor(input.provider);
  if (billing === 'local') return { kind: 'local' };
  if (billing === 'subscription') return { kind: 'subscription' };

  const price = modelPriceFor(input.model);
  if (price === null) return { kind: 'unknown' };

  const inputTokens = tokenCount(input.usage.inputTokens);
  const outputTokens = tokenCount(input.usage.outputTokens);
  const inputUsd = (inputTokens / 1_000_000) * price.inputPerMillionUsd;
  const outputUsd = (outputTokens / 1_000_000) * price.outputPerMillionUsd;
  return { kind: 'known', usd: inputUsd + outputUsd, inputUsd, outputUsd, price };
}
