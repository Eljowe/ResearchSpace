import { describe, expect, it } from 'vitest';
import type { LlmSettings } from '../../../src/services/contracts';
import {
  draftFromSettings,
  draftMatchesSavedConnection,
  isDraftDirty,
} from '../../../src/features/settings/llmSettingsSync';

const SAVED: LlmSettings = {
  provider: 'anthropic',
  model: 'claude-sonnet-4-6',
  baseUrl: 'https://gateway.example/v1',
  monthlyBudgetUsd: 12,
  promptVersion: 'brief@7',
};

describe('draftFromSettings', () => {
  it('turns stored settings into field text', () => {
    expect(draftFromSettings(SAVED)).toEqual({
      provider: 'anthropic',
      model: 'claude-sonnet-4-6',
      baseUrl: 'https://gateway.example/v1',
      budget: '12',
    });
  });
});

describe('isDraftDirty', () => {
  const clean = draftFromSettings(SAVED);

  it('compares an unchanged form as clean, ignoring trim and number formatting', () => {
    expect(isDraftDirty(clean, SAVED)).toBe(false);
    expect(isDraftDirty({ ...clean, model: '  claude-sonnet-4-6  ', budget: '12.00' }, SAVED)).toBe(
      false,
    );
  });

  it('treats an empty budget field as zero', () => {
    expect(isDraftDirty({ ...clean, budget: '' }, { ...SAVED, monthlyBudgetUsd: 0 })).toBe(false);
  });

  it.each([
    ['provider', { provider: 'openai' as const }],
    ['model', { model: 'claude-haiku-4-5' }],
    ['base URL', { baseUrl: 'https://other.example/v1' }],
    ['budget', { budget: '13' }],
  ])('reports an edited %s as dirty', (_label, patch) => {
    expect(isDraftDirty({ ...clean, ...patch }, SAVED)).toBe(true);
  });

  it('reports a non-numeric budget as dirty', () => {
    expect(isDraftDirty({ ...clean, budget: 'lots' }, SAVED)).toBe(true);
  });
});

describe('draftMatchesSavedConnection', () => {
  const draft = draftFromSettings(SAVED);

  it('matches the saved provider, model and base URL after trimming', () => {
    expect(
      draftMatchesSavedConnection(
        {
          provider: 'anthropic',
          model: ' claude-sonnet-4-6 ',
          baseUrl: ' https://gateway.example/v1 ',
        },
        SAVED,
      ),
    ).toBe(true);
  });

  it('ignores the budget field', () => {
    expect(draftMatchesSavedConnection(draft, SAVED)).toBe(true);
  });

  it.each([
    ['provider', { provider: 'openai' as const }],
    ['model', { model: 'claude-haiku-4-5' }],
    ['base URL', { baseUrl: '' }],
  ])('does not match after a %s edit', (_label, patch) => {
    expect(draftMatchesSavedConnection({ ...draft, ...patch }, SAVED)).toBe(false);
  });
});
