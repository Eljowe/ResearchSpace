import { describe, expect, it } from 'vitest';
import type { BriefGenerationPhase } from '../../../src/services/brief/generate';
import { createMockProvider } from '../../../src/services/llm/mock';
import type { BriefProviderResolution } from '../../../src/services/llm/selection';
import { MISSING_KEY_MESSAGE } from '../../../src/services/llm/selection';
import {
  briefProvenance,
  generateDisabledReason,
  phaseText,
  providerChipLabel,
  type BriefProvenanceConfig,
  type GenerateAvailability,
} from '../../../src/features/reader/briefPaneModel';

describe('generateDisabledReason', () => {
  const cases: { label: string; input: GenerateAvailability; expected: string | null }[] = [
    {
      label: 'asks for a PDF when none is open',
      input: { hasPdf: false, hasExtraction: false, sectionCount: 0 },
      expected: 'Open a PDF to generate a grounded brief from its sections.',
    },
    {
      label: 'blames extraction when the PDF has no index',
      input: { hasPdf: true, hasExtraction: false, sectionCount: 0 },
      expected:
        'Text extraction failed for this PDF, so there is no text to ground claims against.',
    },
    {
      label: 'reports missing sections when extraction produced none',
      input: { hasPdf: true, hasExtraction: true, sectionCount: 0 },
      expected: 'No top-level sections were detected, so there is nothing to summarise.',
    },
    {
      label: 'allows generation when every prerequisite is met',
      input: { hasPdf: true, hasExtraction: true, sectionCount: 3 },
      expected: null,
    },
  ];

  it.each(cases)('$label', ({ input, expected }) => {
    expect(generateDisabledReason(input)).toBe(expected);
  });

  it('reports only the first missing prerequisite', () => {
    expect(
      generateDisabledReason({ hasPdf: false, hasExtraction: false, sectionCount: 0 }),
    ).toMatch(/^Open a PDF/);
    expect(generateDisabledReason({ hasPdf: true, hasExtraction: false, sectionCount: 0 })).toMatch(
      /^Text extraction failed/,
    );
  });
});

describe('phaseText', () => {
  const cases: { phase: BriefGenerationPhase; expected: string }[] = [
    { phase: 'prompt', expected: 'Building the prompt from the detected sections' },
    { phase: 'model', expected: 'Asking the provider for a grounded brief' },
    { phase: 'grounding', expected: 'Resolving every quote against the PDF text' },
  ];

  it.each(cases)('describes the $phase phase', ({ phase, expected }) => {
    expect(phaseText(phase)).toBe(expected);
  });

  it('gives every phase distinct copy', () => {
    const lines = cases.map((entry) => phaseText(entry.phase));
    expect(new Set(lines).size).toBe(cases.length);
  });
});

describe('providerChipLabel', () => {
  const providerResolution: BriefProviderResolution = {
    kind: 'provider',
    id: 'anthropic',
    label: 'Anthropic',
    model: 'claude-haiku-4-5',
    provider: createMockProvider(),
  };

  const unavailableResolution: BriefProviderResolution = {
    kind: 'unavailable',
    id: 'anthropic',
    label: 'Anthropic',
    model: 'claude-sonnet-4-6',
    code: 'E_LLM_AUTH',
    reason: MISSING_KEY_MESSAGE,
  };

  it('says it is resolving before the first resolution', () => {
    expect(providerChipLabel(null)).toBe('Resolving provider…');
  });

  it('names the mock in document mode', () => {
    expect(providerChipLabel({ kind: 'mock' })).toBe('mock, document mode');
  });

  it('names the configured provider and model', () => {
    expect(providerChipLabel(providerResolution)).toBe('Anthropic, claude-haiku-4-5');
  });

  it('shows the failure copy, never a mock label, when the provider is unavailable', () => {
    const label = providerChipLabel(unavailableResolution);

    expect(label).toBe(MISSING_KEY_MESSAGE);
    expect(label).toContain('Settings → Providers');
    expect(label).not.toMatch(/mock/i);
  });

  it('matches the resolution a click would use for every kind', () => {
    const labels = [
      providerChipLabel(null),
      providerChipLabel({ kind: 'mock' }),
      providerChipLabel(providerResolution),
      providerChipLabel(unavailableResolution),
    ];

    expect(new Set(labels).size).toBe(labels.length);
  });
});

describe('briefProvenance', () => {
  const openai: BriefProvenanceConfig = { label: 'OpenAI', model: 'gpt-6-luna' };

  const cases: {
    label: string;
    record: { model: string } | null;
    configured: BriefProvenanceConfig;
    expected: { label: string; model: string; stale: boolean };
  }[] = [
    {
      label: 'names a stored mock record and marks it stale under a network provider',
      record: { model: 'mock' },
      configured: openai,
      expected: { label: 'Mock (offline fixtures)', model: 'mock', stale: true },
    },
    {
      label: 'keeps the configured label when the record used the same model',
      record: { model: 'gpt-6-luna' },
      configured: openai,
      expected: { label: 'OpenAI', model: 'gpt-6-luna', stale: false },
    },
    {
      label: 'names the configured provider when no record exists',
      record: null,
      configured: openai,
      expected: { label: 'OpenAI', model: 'gpt-6-luna', stale: false },
    },
    {
      label: 'treats an empty record model as unknown and not stale',
      record: { model: '  ' },
      configured: openai,
      expected: { label: 'Unknown provider', model: '', stale: false },
    },
    {
      label: 'derives another registry model label from the record',
      record: { model: 'claude-haiku-4-5' },
      configured: openai,
      expected: { label: 'Anthropic', model: 'claude-haiku-4-5', stale: true },
    },
    {
      label: 'keeps a custom model id as its own label',
      record: { model: 'house-model-2' },
      configured: openai,
      expected: { label: 'house-model-2', model: 'house-model-2', stale: true },
    },
    {
      label: 'compares trimmed model ids',
      record: { model: ' gpt-6-luna ' },
      configured: { label: 'OpenAI', model: ' gpt-6-luna ' },
      expected: { label: 'OpenAI', model: 'gpt-6-luna', stale: false },
    },
  ];

  it.each(cases)('$label', ({ record, configured, expected }) => {
    expect(briefProvenance(record, configured)).toEqual(expected);
  });

  it('marks a named record stale when the settings name no model', () => {
    expect(briefProvenance({ model: 'mock' }, { label: 'Mock', model: '  ' })).toEqual({
      label: 'Mock (offline fixtures)',
      model: 'mock',
      stale: true,
    });
  });
});
