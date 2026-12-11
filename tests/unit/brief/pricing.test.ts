import { describe, expect, it } from 'vitest';
import {
  MODEL_PRICES,
  PRICING_AS_OF,
  estimateBriefCost,
  modelPriceFor,
} from '../../../src/lib/brief/pricing';

describe('PRICING_AS_OF', () => {
  it('names the date the list prices were read', () => {
    expect(PRICING_AS_OF).toBe('2026-12-11');
  });
});

describe('MODEL_PRICES', () => {
  it('keeps the Anthropic and Gemini rows and prices the current generation', () => {
    expect(MODEL_PRICES['claude-haiku-5-5']).toEqual({
      inputPerMillionUsd: 0.1,
      outputPerMillionUsd: 0.5,
    });
    expect(MODEL_PRICES['claude-sonnet-5-5']).toEqual({
      inputPerMillionUsd: 2,
      outputPerMillionUsd: 10,
    });
    expect(MODEL_PRICES['claude-sonnet-4-6']).toEqual({
      inputPerMillionUsd: 3,
      outputPerMillionUsd: 15,
    });
    expect(MODEL_PRICES['claude-haiku-4-5']).toEqual({
      inputPerMillionUsd: 0.8,
      outputPerMillionUsd: 4,
    });
    expect(MODEL_PRICES['gemini-3.5-flash-lite']).toEqual({
      inputPerMillionUsd: 0.3,
      outputPerMillionUsd: 2.5,
    });
    expect(MODEL_PRICES['gemini-3.8-flash']).toEqual({
      inputPerMillionUsd: 0.75,
      outputPerMillionUsd: 3.75,
    });
    expect(MODEL_PRICES['gemini-2.5-flash']).toEqual({
      inputPerMillionUsd: 0.3,
      outputPerMillionUsd: 2.5,
    });
    expect(MODEL_PRICES['gemini-2.5-pro']).toEqual({
      inputPerMillionUsd: 1.25,
      outputPerMillionUsd: 10,
    });
  });

  const representativeOpenAi: {
    model: string;
    inputPerMillionUsd: number;
    outputPerMillionUsd: number;
  }[] = [
    { model: 'gpt-6-luna', inputPerMillionUsd: 0.1, outputPerMillionUsd: 0.5 },
    { model: 'gpt-5.6-luna', inputPerMillionUsd: 0.2, outputPerMillionUsd: 1.2 },
    { model: 'gpt-6.1-terra', inputPerMillionUsd: 1, outputPerMillionUsd: 5 },
    { model: 'gpt-4o-mini', inputPerMillionUsd: 0.15, outputPerMillionUsd: 0.6 },
    { model: 'o3-pro', inputPerMillionUsd: 20, outputPerMillionUsd: 80 },
  ];

  it.each(representativeOpenAi)('prices $model from the vendor list', (expected) => {
    expect(MODEL_PRICES[expected.model]).toEqual({
      inputPerMillionUsd: expected.inputPerMillionUsd,
      outputPerMillionUsd: expected.outputPerMillionUsd,
    });
  });

  it('gives every priced model finite positive input and output rates', () => {
    for (const [model, price] of Object.entries(MODEL_PRICES)) {
      expect(Number.isFinite(price.inputPerMillionUsd), `${model} input`).toBe(true);
      expect(Number.isFinite(price.outputPerMillionUsd), `${model} output`).toBe(true);
      expect(price.inputPerMillionUsd, `${model} input`).toBeGreaterThan(0);
      expect(price.outputPerMillionUsd, `${model} output`).toBeGreaterThan(0);
    }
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
      label: 'prices gpt-6-luna',
      model: 'gpt-6-luna',
      expectedInput: 0.1,
      expectedOutput: 0.5,
    },
    {
      label: 'prices gpt-5.6-luna',
      model: 'gpt-5.6-luna',
      expectedInput: 0.2,
      expectedOutput: 1.2,
    },
    {
      label: 'prices gpt-6.1-terra',
      model: 'gpt-6.1-terra',
      expectedInput: 1,
      expectedOutput: 5,
    },
    {
      label: 'keeps the deprecated gpt-5.4-nano priced',
      model: 'gpt-5.4-nano',
      expectedInput: 0.2,
      expectedOutput: 1.25,
    },
    {
      label: 'prices a padded ternary id',
      model: '  gpt-6.1-terra  ',
      expectedInput: 1,
      expectedOutput: 5,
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

  it('prices an OpenAI small model from the vendor list', () => {
    const estimate = estimateBriefCost({
      provider: 'openai',
      model: 'gpt-6-luna',
      usage: { inputTokens: 1_000_000, outputTokens: 1_000_000 },
    });

    expect(estimate.kind).toBe('known');
    if (estimate.kind !== 'known') throw new Error('expected a known estimate');
    expect(estimate.inputUsd).toBeCloseTo(0.1, 10);
    expect(estimate.outputUsd).toBeCloseTo(0.5, 10);
    expect(estimate.usd).toBeCloseTo(0.6, 10);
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
