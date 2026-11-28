/**
 * Monthly budget model (TASKS budget enforcement).
 *
 * The spend estimate is derived from stored usage and the same list-price table
 * the brief pane uses. Unknown models contribute zero dollars but still count as
 * calls; a zero budget means no limit; reaching the budget refuses the next run.
 */

import { describe, expect, it } from 'vitest';
import {
  estimateMonthlySpend,
  evaluateMonthlyBudget,
  formatBudgetUsd,
  type MonthUsageLike,
} from '../../../src/lib/brief/budget';

function usage(overrides: Partial<MonthUsageLike> = {}): MonthUsageLike {
  return {
    month: '2026-11',
    calls: 1,
    inputTokens: 0,
    outputTokens: 0,
    models: [],
    ...overrides,
  };
}

/**
 * `gpt-5` lists $1.25 per 1M input and $10 per 1M output, so these tokens cost
 * 0.25 + 1.00 = $1.25 exactly.
 */
const pricedUsage = usage({
  calls: 3,
  inputTokens: 200_000,
  outputTokens: 100_000,
  models: [{ model: 'gpt-5', calls: 3, inputTokens: 200_000, outputTokens: 100_000 }],
});

describe('estimateMonthlySpend', () => {
  it('prices known models from input and output tokens', () => {
    const estimate = estimateMonthlySpend(pricedUsage);

    expect(estimate.usd).toBeCloseTo(1.25, 10);
    expect(estimate.calls).toBe(3);
    expect(estimate.pricedModels).toBe(1);
    expect(estimate.unpricedModels).toEqual([]);
  });

  it('never charges local or subscription runs, even for a priced model id', () => {
    const estimate = estimateMonthlySpend(
      usage({
        calls: 4,
        inputTokens: 600_000,
        outputTokens: 300_000,
        models: [
          {
            provider: 'mock',
            model: 'claude-sonnet-4-6',
            calls: 1,
            inputTokens: 100_000,
            outputTokens: 50_000,
          },
          {
            provider: 'ollama',
            model: 'claude-sonnet-4-6',
            calls: 1,
            inputTokens: 100_000,
            outputTokens: 50_000,
          },
          {
            provider: 'opencode',
            model: 'claude-sonnet-4-6',
            calls: 2,
            inputTokens: 400_000,
            outputTokens: 200_000,
          },
        ],
      }),
    );

    expect(estimate.usd).toBe(0);
    expect(estimate.calls).toBe(4);
    expect(estimate.pricedModels).toBe(0);
    expect(estimate.unpricedModels).toEqual([]);
  });

  it('prices only the metered rows of a mixed month', () => {
    const estimate = estimateMonthlySpend(
      usage({
        calls: 3,
        models: [
          { model: 'gpt-5', calls: 1, inputTokens: 200_000, outputTokens: 100_000 },
          {
            provider: 'opencode',
            model: 'gpt-5',
            calls: 2,
            inputTokens: 900_000,
            outputTokens: 900_000,
          },
        ],
      }),
    );

    expect(estimate.usd).toBeCloseTo(1.25, 10);
    expect(estimate.pricedModels).toBe(1);
    expect(estimate.unpricedModels).toEqual([]);
  });

  it('prices a row with no provider by model, as legacy rows did', () => {
    const estimate = estimateMonthlySpend(
      usage({
        models: [
          {
            provider: null,
            model: 'gpt-5',
            calls: 1,
            inputTokens: 200_000,
            outputTokens: 100_000,
          },
        ],
      }),
    );

    expect(estimate.usd).toBeCloseTo(1.25, 10);
    expect(estimate.pricedModels).toBe(1);
  });

  it('prices an unknown model at zero but still counts its calls', () => {
    const estimate = estimateMonthlySpend(
      usage({
        calls: 2,
        inputTokens: 900_000,
        outputTokens: 500_000,
        models: [
          {
            model: 'house-model-2',
            calls: 2,
            inputTokens: 900_000,
            outputTokens: 500_000,
          },
        ],
      }),
    );

    expect(estimate.usd).toBe(0);
    expect(estimate.calls).toBe(2);
    expect(estimate.pricedModels).toBe(0);
    expect(estimate.unpricedModels).toEqual(['house-model-2']);
  });

  it('adds priced models and reports unpriced ones beside them', () => {
    const estimate = estimateMonthlySpend(
      usage({
        calls: 4,
        models: [
          { model: 'gpt-5', calls: 1, inputTokens: 200_000, outputTokens: 100_000 },
          { model: 'qwen3:4b', calls: 3, inputTokens: 500_000, outputTokens: 500_000 },
        ],
      }),
    );

    expect(estimate.usd).toBeCloseTo(1.25, 10);
    expect(estimate.calls).toBe(4);
    expect(estimate.pricedModels).toBe(1);
    expect(estimate.unpricedModels).toEqual(['qwen3:4b']);
  });

  it('clamps unusable token and call counts instead of printing nonsense', () => {
    const estimate = estimateMonthlySpend(
      usage({
        calls: Number.NaN,
        models: [
          {
            model: 'gpt-5',
            calls: 1,
            inputTokens: -100,
            outputTokens: Number.POSITIVE_INFINITY,
          },
        ],
      }),
    );

    expect(estimate.usd).toBe(0);
    expect(estimate.calls).toBe(0);
  });
});

describe('evaluateMonthlyBudget', () => {
  it.each<{ label: string; budgetUsd: number; status: 'allowed' | 'exceeded' }>([
    { label: 'spend below the budget', budgetUsd: 2, status: 'allowed' },
    { label: 'spend exactly at the budget', budgetUsd: 1.25, status: 'exceeded' },
    { label: 'spend above the budget', budgetUsd: 1, status: 'exceeded' },
  ])('$label is $status', ({ budgetUsd, status }) => {
    const verdict = evaluateMonthlyBudget({ budgetUsd, usage: pricedUsage });

    expect(verdict.status).toBe(status);
    expect(verdict.spendUsd).toBeCloseTo(1.25, 10);
  });

  it('treats a zero budget as unlimited', () => {
    const verdict = evaluateMonthlyBudget({ budgetUsd: 0, usage: pricedUsage });

    expect(verdict.status).toBe('allowed');
    if (verdict.status !== 'allowed') throw new Error('expected an allowed verdict');
    expect(verdict.unlimited).toBe(true);
  });

  it.each([-5, Number.NaN, Number.POSITIVE_INFINITY])(
    'treats an unusable budget of %s as unlimited',
    (budgetUsd) => {
      const verdict = evaluateMonthlyBudget({ budgetUsd, usage: pricedUsage });

      expect(verdict.status).toBe('allowed');
      if (verdict.status !== 'allowed') throw new Error('expected an allowed verdict');
      expect(verdict.unlimited).toBe(true);
    },
  );

  it('allows a small budget when only local and subscription runs happened', () => {
    const verdict = evaluateMonthlyBudget({
      budgetUsd: 0.01,
      usage: usage({
        calls: 4,
        models: [
          {
            provider: 'ollama',
            model: 'gpt-5',
            calls: 2,
            inputTokens: 900_000,
            outputTokens: 900_000,
          },
          {
            provider: 'opencode',
            model: 'gpt-5',
            calls: 2,
            inputTokens: 900_000,
            outputTokens: 900_000,
          },
        ],
      }),
    });

    expect(verdict.status).toBe('allowed');
    expect(verdict.spendUsd).toBe(0);
  });

  it('allows a small budget when only unpriced models ran', () => {
    const verdict = evaluateMonthlyBudget({
      budgetUsd: 0.01,
      usage: usage({
        calls: 4,
        models: [{ model: 'qwen3:4b', calls: 4, inputTokens: 1_000_000, outputTokens: 1_000_000 }],
      }),
    });

    expect(verdict.status).toBe('allowed');
    expect(verdict.spendUsd).toBe(0);
  });

  it('carries the exact refusal sentence with both numbers', () => {
    const verdict = evaluateMonthlyBudget({ budgetUsd: 1, usage: pricedUsage });

    expect(verdict.status).toBe('exceeded');
    if (verdict.status !== 'exceeded') throw new Error('expected an exceeded verdict');
    expect(verdict.message).toBe(
      'Monthly budget reached ($1.25 of $1.00). Raise it in Settings, or wait until next month.',
    );
  });
});

describe('formatBudgetUsd', () => {
  it.each<{ usd: number; expected: string }>([
    { usd: 0, expected: '$0.00' },
    { usd: 0.004, expected: '$0.00' },
    { usd: 1.256, expected: '$1.26' },
    { usd: 1234.5, expected: '$1,234.50' },
    { usd: -3, expected: '$0.00' },
    { usd: Number.NaN, expected: '$0.00' },
  ])('formats $usd as $expected', ({ usd, expected }) => {
    expect(formatBudgetUsd(usd)).toBe(expected);
  });
});
