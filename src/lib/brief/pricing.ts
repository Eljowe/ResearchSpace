/**
 * List-price estimates for a stored brief's token usage.
 *
 * The number shown beside the tokens is derived on read from the recorded
 * usage and a hand-written price table; it is never persisted. `cost_usd` on
 * the brief row stays reserved for a later totals feature. Prices are USD per
 * one million tokens, as of `PRICING_AS_OF`; actual billing may differ.
 *
 * Subscriptions and local models have no per-token price. OpenCode Go is a
 * subscription (see the transport comment), so every model behind it is
 * "included" even when its model id is also sold per token elsewhere. Mock and
 * Ollama run on this machine: no API charge.
 *
 * Pure and synchronous: no I/O, no React, no provider types.
 */

export const PRICING_AS_OF = '2026-11-22';

export interface ModelPrice {
  inputPerMillionUsd: number;
  outputPerMillionUsd: number;
}

/** Known list prices, USD per 1M tokens. A model missing here is unpriceable. */
export const MODEL_PRICES: Readonly<Record<string, ModelPrice>> = {
  'claude-sonnet-4-6': { inputPerMillionUsd: 3, outputPerMillionUsd: 15 },
  'claude-haiku-4-5': { inputPerMillionUsd: 0.8, outputPerMillionUsd: 4 },
  'gpt-5': { inputPerMillionUsd: 1.25, outputPerMillionUsd: 10 },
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
  const provider = (input.provider ?? '').trim().toLowerCase();
  if (provider === 'mock' || provider === 'ollama') return { kind: 'local' };
  if (provider === 'opencode') return { kind: 'subscription' };

  const price = modelPriceFor(input.model);
  if (price === null) return { kind: 'unknown' };

  const inputTokens = tokenCount(input.usage.inputTokens);
  const outputTokens = tokenCount(input.usage.outputTokens);
  const inputUsd = (inputTokens / 1_000_000) * price.inputPerMillionUsd;
  const outputUsd = (outputTokens / 1_000_000) * price.outputPerMillionUsd;
  return { kind: 'known', usd: inputUsd + outputUsd, inputUsd, outputUsd, price };
}
