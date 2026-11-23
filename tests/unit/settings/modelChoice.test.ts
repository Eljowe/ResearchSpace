/**
 * Model-field choices (`features/settings/modelChoice`).
 *
 * The Settings model field is a select: these tables pin which ids it offers,
 * how local tags are labelled and ordered, when `(default)` is shown, and how a
 * stored model maps back to a select value or the custom entry.
 */

import { describe, expect, it } from 'vitest';
import {
  CUSTOM_MODEL_VALUE,
  modelFieldState,
  modelOptions,
  modelSwitchPlan,
  type ModelFieldState,
  type ModelOption,
  type ModelSwitchPlan,
  type ModelSwitchTarget,
} from '../../../src/features/settings/modelChoice';
import type { LlmSettings } from '../../../src/services/contracts';

const LOCAL_SIZES: Readonly<Record<string, number>> = {
  'qwen3:4b': 2_500_000_000,
  'qwen3:8b': 5_200_000_000,
};

function localSize(model: string): number | null {
  return LOCAL_SIZES[model] ?? null;
}

const HOSTED_OPTIONS: readonly ModelOption[] = [
  { id: 'gpt-5', label: 'gpt-5 (default)' },
  { id: 'gpt-5-mini', label: 'gpt-5-mini' },
  { id: CUSTOM_MODEL_VALUE, label: 'Custom model id…' },
];

const FIXED_OPTIONS: readonly ModelOption[] = [
  { id: 'gpt-5', label: 'gpt-5 (default)' },
  { id: 'gpt-5-mini', label: 'gpt-5-mini' },
];

describe('modelOptions', () => {
  describe('local', () => {
    it('lists installed tags first, then the known models', () => {
      const result = modelOptions({
        models: ['qwen3:4b', 'qwen3:8b'],
        defaultModel: 'qwen3:4b',
        local: true,
        installed: ['qwen3:8b', 'gemma3:4b'],
        sizeFor: localSize,
        allowCustom: true,
      });

      expect(result).toEqual([
        { id: 'qwen3:8b', label: 'qwen3:8b — installed' },
        { id: 'gemma3:4b', label: 'gemma3:4b — installed' },
        { id: 'qwen3:4b', label: 'qwen3:4b — about 2.5 GB' },
        { id: CUSTOM_MODEL_VALUE, label: 'Custom model id…' },
      ]);
    });

    it('dedupes ids case-insensitively and lets the installed tag win', () => {
      const result = modelOptions({
        models: ['Qwen3:4B', 'qwen3:8b', 'QWEN3:8B'],
        defaultModel: 'qwen3:4b',
        local: true,
        installed: ['qwen3:4b'],
        sizeFor: localSize,
        allowCustom: false,
      });

      expect(result).toEqual([
        { id: 'qwen3:4b', label: 'qwen3:4b — installed' },
        { id: 'qwen3:8b', label: 'qwen3:8b — about 5.2 GB' },
      ]);
    });

    it('labels a known size and leaves an unknown tag bare', () => {
      const result = modelOptions({
        models: ['qwen3:4b', 'mystery:7b'],
        defaultModel: 'qwen3:4b',
        local: true,
        installed: [],
        sizeFor: localSize,
        allowCustom: false,
      });

      expect(result).toEqual([
        { id: 'qwen3:4b', label: 'qwen3:4b — about 2.5 GB' },
        { id: 'mystery:7b', label: 'mystery:7b' },
      ]);
    });

    it('trims ids and ignores blank installed tags and models', () => {
      const result = modelOptions({
        models: ['', '  ', ' qwen3:4b '],
        defaultModel: 'qwen3:4b',
        local: true,
        installed: ['', '   ', ' llama3.2:3b '],
        sizeFor: localSize,
        allowCustom: false,
      });

      expect(result).toEqual([
        { id: 'llama3.2:3b', label: 'llama3.2:3b — installed' },
        { id: 'qwen3:4b', label: 'qwen3:4b — about 2.5 GB' },
      ]);
    });
  });

  describe('hosted', () => {
    it.each([
      {
        name: 'a single choice has no default suffix',
        models: ['gpt-5'],
        defaultModel: 'gpt-5',
        expected: [{ id: 'gpt-5', label: 'gpt-5' }],
      },
      {
        name: 'several choices mark only the first as default',
        models: ['gpt-5', 'gpt-5-mini'],
        defaultModel: 'gpt-5',
        expected: [
          { id: 'gpt-5', label: 'gpt-5 (default)' },
          { id: 'gpt-5-mini', label: 'gpt-5-mini' },
        ],
      },
      {
        name: 'an empty list uses the default model as the only choice',
        models: [],
        defaultModel: 'claude-sonnet-4-6',
        expected: [{ id: 'claude-sonnet-4-6', label: 'claude-sonnet-4-6' }],
      },
      {
        name: 'ids are deduped case-insensitively before the default is chosen',
        models: ['gpt-5', 'GPT-5', 'gpt-5-mini'],
        defaultModel: 'gpt-5',
        expected: [
          { id: 'gpt-5', label: 'gpt-5 (default)' },
          { id: 'gpt-5-mini', label: 'gpt-5-mini' },
        ],
      },
      {
        name: 'blank ids are ignored and a lone survivor gets no default suffix',
        models: ['', '   ', ' gpt-5 '],
        defaultModel: 'gpt-5',
        expected: [{ id: 'gpt-5', label: 'gpt-5' }],
      },
    ])('$name', ({ models, defaultModel, expected }) => {
      const result = modelOptions({
        models,
        defaultModel,
        local: false,
        allowCustom: false,
      });

      expect(result).toEqual(expected);
    });

    it.each([
      { name: 'appends the custom entry when allowed', allowCustom: true },
      { name: 'omits the custom entry when not allowed', allowCustom: false },
    ])('$name', ({ allowCustom }) => {
      const result = modelOptions({
        models: ['gpt-5', 'gpt-5-mini'],
        defaultModel: 'gpt-5',
        local: false,
        allowCustom,
      });

      expect(result).toHaveLength(allowCustom ? 3 : 2);
      if (allowCustom) {
        expect(result.at(-1)).toEqual({
          id: CUSTOM_MODEL_VALUE,
          label: 'Custom model id…',
        });
      } else {
        expect(result.map((option) => option.id)).not.toContain(CUSTOM_MODEL_VALUE);
      }
    });
  });
});

interface FieldCase {
  name: string;
  model: string;
  options: readonly ModelOption[];
  customMode: boolean;
  allowCustom: boolean;
  expected: ModelFieldState;
}

const fieldCases: FieldCase[] = [
  {
    name: 'custom mode forces the custom entry',
    model: 'gpt-5',
    options: HOSTED_OPTIONS,
    customMode: true,
    allowCustom: true,
    expected: { selectValue: CUSTOM_MODEL_VALUE, custom: true },
  },
  {
    name: 'custom mode without allowCustom still selects an option',
    model: '',
    options: HOSTED_OPTIONS,
    customMode: true,
    allowCustom: false,
    expected: { selectValue: 'gpt-5', custom: false },
  },
  {
    name: 'a blank model selects the first option',
    model: '',
    options: HOSTED_OPTIONS,
    customMode: false,
    allowCustom: true,
    expected: { selectValue: 'gpt-5', custom: false },
  },
  {
    name: 'a whitespace-only model selects the first option',
    model: '   ',
    options: HOSTED_OPTIONS,
    customMode: false,
    allowCustom: true,
    expected: { selectValue: 'gpt-5', custom: false },
  },
  {
    name: 'an exact model id selects that option',
    model: 'gpt-5-mini',
    options: HOSTED_OPTIONS,
    customMode: false,
    allowCustom: true,
    expected: { selectValue: 'gpt-5-mini', custom: false },
  },
  {
    name: 'a known model id is matched after trimming',
    model: '  gpt-5-mini  ',
    options: HOSTED_OPTIONS,
    customMode: false,
    allowCustom: true,
    expected: { selectValue: 'gpt-5-mini', custom: false },
  },
  {
    name: 'an unknown model with custom allowed selects the custom entry',
    model: 'gpt-6-luna',
    options: HOSTED_OPTIONS,
    customMode: false,
    allowCustom: true,
    expected: { selectValue: CUSTOM_MODEL_VALUE, custom: true },
  },
  {
    name: 'an unknown model without custom falls back to the first option',
    model: 'gpt-6-luna',
    options: FIXED_OPTIONS,
    customMode: false,
    allowCustom: false,
    expected: { selectValue: 'gpt-5', custom: false },
  },
  {
    name: 'a known model without custom still selects that option',
    model: 'gpt-5-mini',
    options: FIXED_OPTIONS,
    customMode: false,
    allowCustom: false,
    expected: { selectValue: 'gpt-5-mini', custom: false },
  },
  {
    name: 'the sentinel is never treated as a stored model id',
    model: CUSTOM_MODEL_VALUE,
    options: FIXED_OPTIONS,
    customMode: false,
    allowCustom: false,
    expected: { selectValue: 'gpt-5', custom: false },
  },
  {
    name: 'empty options leave an empty selection',
    model: '',
    options: [],
    customMode: false,
    allowCustom: true,
    expected: { selectValue: '', custom: false },
  },
  {
    name: 'empty options with an unknown model and custom allowed select custom',
    model: 'gpt-6-luna',
    options: [],
    customMode: false,
    allowCustom: true,
    expected: { selectValue: CUSTOM_MODEL_VALUE, custom: true },
  },
  {
    name: 'empty options with an unknown model and no custom select nothing',
    model: 'gpt-6-luna',
    options: [],
    customMode: false,
    allowCustom: false,
    expected: { selectValue: '', custom: false },
  },
  {
    name: 'empty options in custom mode still select the custom entry',
    model: '',
    options: [],
    customMode: true,
    allowCustom: true,
    expected: { selectValue: CUSTOM_MODEL_VALUE, custom: true },
  },
];

describe('modelFieldState', () => {
  it.each(fieldCases)('$name', ({ model, options, customMode, allowCustom, expected }) => {
    expect(modelFieldState({ model, options, customMode, allowCustom })).toEqual(expected);
  });
});

interface SwitchCase {
  name: string;
  target: ModelSwitchTarget;
  current: Pick<LlmSettings, 'baseUrl' | 'monthlyBudgetUsd'> | null;
  expected: ModelSwitchPlan;
}

const switchCases: SwitchCase[] = [
  {
    name: 'saves the chosen pair with the stored base URL and budget',
    target: { provider: 'anthropic', model: 'claude-haiku-4-5' },
    current: { baseUrl: 'https://gateway.example/v1', monthlyBudgetUsd: 25 },
    expected: {
      ok: true,
      payload: {
        provider: 'anthropic',
        model: 'claude-haiku-4-5',
        baseUrl: 'https://gateway.example/v1',
        monthlyBudgetUsd: 25,
      },
    },
  },
  {
    name: 'a configured budget survives a switch to a local model',
    target: { provider: 'ollama', model: 'qwen3:4b' },
    current: { monthlyBudgetUsd: 12.5 },
    expected: {
      ok: true,
      payload: {
        provider: 'ollama',
        model: 'qwen3:4b',
        baseUrl: '',
        monthlyBudgetUsd: 12.5,
      },
    },
  },
  {
    name: 'a budget of zero stays zero rather than being invented',
    target: { provider: 'mock', model: 'mock' },
    current: { baseUrl: '', monthlyBudgetUsd: 0 },
    expected: {
      ok: true,
      payload: { provider: 'mock', model: 'mock', baseUrl: '', monthlyBudgetUsd: 0 },
    },
  },
  {
    name: 'refuses while settings have not loaded',
    target: { provider: 'anthropic', model: 'claude-haiku-4-5' },
    current: null,
    expected: { ok: false, reason: 'settings-unavailable' },
  },
];

describe('modelSwitchPlan', () => {
  it.each(switchCases)('$name', ({ target, current, expected }) => {
    expect(modelSwitchPlan(target, current)).toEqual(expected);
  });
});
