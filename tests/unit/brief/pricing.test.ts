import { describe, expect, it } from 'vitest';
import {
  MODEL_PRICES,
  PRICING_AS_OF,
  estimateBriefCost,
  modelPriceFor,
} from '../../../src/lib/brief/pricing';

describe('PRICING_AS_OF', () => {
  it('names the date the list prices were read', () => {
    expect(PRICING_AS_OF).toBe('2026-11-22');
  });
});

describe('MODEL_PRICES', () => {
  it('lists the five priced models with input and output rates', () => {
    expect(Object.keys(MODEL_PRICES).sort()).toEqual([
      'claude-haiku-4-5',
      'claude-sonnet-4-6',
      'gemini-2.5-flash',
      'gemini-2.5-pro',
      'gpt-5',
    ]);
    expect(MODEL_PRICES['claude-sonnet-4-6']).toEqual({
      inputPerMillionUsd: 3,
      outputPerMillionUsd: 15,
    });
  });
});

describe('modelPriceFor', () => {
  const cases: { label: string; model: string; expectedInput: number; expectedOutput: number }[] = [
    {
      label: 'prices Sonnet',
      model: 'claude-sonnet-4-6',
      expectedInput: 3,
      expectedOutput: 15,
    },
    {
      label: 'prices Haiku',
      model: 'claude-haiku-4-5',
      expectedInput: 0.8,
      expectedOutput: 4,
    },
    {
      label: 'prices gpt-5',
      model: 'gpt-5',
      expectedInput: 1.25,
      expectedOutput: 10,
    },
    {
      label: 'prices Gemini Flash',
      model: 'gemini-2.5-flash',
      expectedInput: 0.3,
      expectedOutput: 2.5,
    },
    {
      label: 'prices Gemini Pro',
      model: 'gemini-2.5-pro',
      expectedInput: 1.25,
      expectedOutput: 10,
    },
    {
      label: 'trims the model id',
      model: '  gpt-5  ',
      expectedInput: 1.25,
      expectedOutput: 10,
    },
  ];

  it.each(cases)('$label', ({ model, expectedInput, expectedOutput }) => {
    expect(modelPriceFor(model)).toEqual({
      inputPerMillionUsd: expectedInput,
      outputPerMillionUsd: expectedOutput,
    });
  });

  it.each([
    { label: 'an unlisted model', model: 'house-model-2' },
    { label: 'the mock model', model: 'mock' },
    { label: 'a local model', model: 'qwen3:4b' },
    { label: 'an empty model id', model: '   ' },
  ])('returns null for $label', ({ model }) => {
    expect(modelPriceFor(model)).toBeNull();
  });
});

describe('estimateBriefCost', () => {
  const usage = { inputTokens: 1000, outputTokens: 1000 };

  it('treats the mock provider as free regardless of the model', () => {
    expect(estimateBriefCost({ provider: 'mock', model: 'claude-sonnet-4-6', usage })).toEqual({
      kind: 'local',
    });
  });

  it('treats Ollama as free regardless of the model', () => {
    expect(estimateBriefCost({ provider: 'ollama', model: 'qwen3:4b', usage })).toEqual({
      kind: 'local',
    });
  });

  it('treats a record with no provider and an unlisted model as unknown', () => {
    expect(estimateBriefCost({ provider: null, model: 'mock', usage })).toEqual({
      kind: 'unknown',
    });
  });

  it.each([
    { model: 'gpt-6-luna' },
    { model: 'gpt-5.6-luna' },
    { model: 'gpt-5.4-nano' },
    { model: 'claude-sonnet-4-6' },
    { model: 'gpt-5' },
  ])('treats $model behind OpenCode Go as a subscription, not a price', ({ model }) => {
    expect(estimateBriefCost({ provider: 'opencode', model, usage })).toEqual({
      kind: 'subscription',
    });
  });

  it('computes a known list price from input and output tokens', () => {
    const estimate = estimateBriefCost({
      provider: 'anthropic',
      model: 'claude-sonnet-4-6',
      usage,
    });

    expect(estimate.kind).toBe('known');
    if (estimate.kind !== 'known') throw new Error('expected a known estimate');
    expect(estimate.inputUsd).toBeCloseTo(0.003, 10);
    expect(estimate.outputUsd).toBeCloseTo(0.015, 10);
    expect(estimate.usd).toBeCloseTo(0.018, 10);
    expect(estimate.price).toEqual(MODEL_PRICES['claude-sonnet-4-6']);
  });

  it('sums every attempt because usage is already a total', () => {
    const estimate = estimateBriefCost({
      provider: 'openai',
      model: 'gpt-5',
      usage: { inputTokens: 2_000_000, outputTokens: 1_000_000 },
    });

    expect(estimate.kind).toBe('known');
    if (estimate.kind !== 'known') throw new Error('expected a known estimate');
    expect(estimate.usd).toBeCloseTo(12.5, 10);
  });

  it('reports zero cost for zero usage', () => {
    expect(
      estimateBriefCost({
        provider: 'google',
        model: 'gemini-2.5-flash',
        usage: { inputTokens: 0, outputTokens: 0 },
      }),
    ).toEqual({
      kind: 'known',
      usd: 0,
      inputUsd: 0,
      outputUsd: 0,
      price: MODEL_PRICES['gemini-2.5-flash'],
    });
  });

  it('clamps negative and non-finite token counts to zero', () => {
    const estimate = estimateBriefCost({
      provider: 'anthropic',
      model: 'claude-sonnet-4-6',
      usage: { inputTokens: -100, outputTokens: Number.NaN },
    });

    expect(estimate).toEqual({
      kind: 'known',
      usd: 0,
      inputUsd: 0,
      outputUsd: 0,
      price: MODEL_PRICES['claude-sonnet-4-6'],
    });
  });

  it.each([
    { label: 'an unlisted model under a known provider', provider: 'anthropic', model: 'house-2' },
    { label: 'a local model under a hosted provider', provider: 'openai', model: 'qwen3:4b' },
    { label: 'an empty model', provider: 'google', model: '  ' },
    { label: 'an unknown provider and model', provider: 'acme', model: 'acme-1' },
  ])('reports unknown for $label', ({ provider, model }) => {
    expect(estimateBriefCost({ provider, model, usage })).toEqual({ kind: 'unknown' });
  });
});
