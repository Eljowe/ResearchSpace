import { describe, expect, it } from 'vitest';
import { PRICING_AS_OF, type CostEstimate } from '../../../src/lib/brief/pricing';
import type { BriefGenerationPhase } from '../../../src/services/brief/generate';
import { createMockProvider } from '../../../src/services/llm/mock';
import type { BriefProviderResolution } from '../../../src/services/llm/selection';
import { MISSING_KEY_MESSAGE } from '../../../src/services/llm/selection';
import {
  briefPromptTitle,
  briefProvenance,
  briefSectionLabel,
  canUseLocalFallback,
  costEstimateTitle,
  elapsedLabel,
  formatCostEstimate,
  formatCostUsd,
  generateDisabledReason,
  generationStatusLine,
  phaseIndex,
  phaseText,
  providerChipLabel,
  type BriefProvenanceConfig,
  type BriefPromptTitleInput,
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
      label: 'refuses a locally picked PDF even when extraction and sections exist',
      input: { hasPdf: true, hasExtraction: true, sectionCount: 3, detached: true },
      expected: 'This PDF is not in your library. Import it before generating a brief.',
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

  it('puts the detached reason ahead of every other prerequisite', () => {
    expect(
      generateDisabledReason({
        hasPdf: false,
        hasExtraction: false,
        sectionCount: 0,
        detached: true,
      }),
    ).toMatch(/^This PDF is not in your library/);
  });
});

describe('briefSectionLabel', () => {
  const titles = { s1: '1 Introduction', s2: '  2 Method  ', s3: '   ' };

  const cases: {
    label: string;
    sectionId: string;
    titles: Readonly<Record<string, string>> | undefined;
    index: number;
    expected: string;
  }[] = [
    {
      label: 'uses the detected heading text',
      sectionId: 's1',
      titles,
      index: 0,
      expected: '1 Introduction',
    },
    {
      label: 'trims the detected heading text',
      sectionId: 's2',
      titles,
      index: 1,
      expected: '2 Method',
    },
    {
      label: 'falls back to the section order when the title is blank',
      sectionId: 's3',
      titles,
      index: 2,
      expected: 'Section 3',
    },
    {
      label: 'falls back to the section order when the id has no title',
      sectionId: 's9',
      titles,
      index: 4,
      expected: 'Section 5',
    },
    {
      label: 'falls back to the section order without a title map',
      sectionId: 's1',
      titles: undefined,
      index: 0,
      expected: 'Section 1',
    },
  ];

  it.each(cases)('$label', ({ sectionId, titles: map, index, expected }) => {
    expect(briefSectionLabel(sectionId, map, index)).toBe(expected);
  });

  it('never shows the internal section id', () => {
    expect(briefSectionLabel('s7', undefined, 6)).not.toBe('s7');
  });
});

describe('briefPromptTitle', () => {
  const cases: { label: string; input: BriefPromptTitleInput; expected: string }[] = [
    {
      label: 'names the paper by its library title',
      input: { overviewTitle: 'Routing at Scale', detached: false, fileName: 'routing.pdf' },
      expected: 'Routing at Scale',
    },
    {
      label: 'trims the library title',
      input: { overviewTitle: '  Routing at Scale  ', detached: false, fileName: 'routing.pdf' },
      expected: 'Routing at Scale',
    },
    {
      label: 'falls back to the file name when the library has no row',
      input: { overviewTitle: null, detached: false, fileName: 'routing.pdf' },
      expected: 'routing.pdf',
    },
    {
      label: 'falls back to the file name for a blank title',
      input: { overviewTitle: '   ', detached: false, fileName: 'routing.pdf' },
      expected: 'routing.pdf',
    },
    {
      label: 'uses the file name for a detached file even when the route has a title',
      input: { overviewTitle: 'Routing at Scale', detached: true, fileName: 'local-draft.pdf' },
      expected: 'local-draft.pdf',
    },
  ];

  it.each(cases)('$label', ({ input, expected }) => {
    expect(briefPromptTitle(input)).toBe(expected);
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

describe('phaseIndex', () => {
  const cases: { phase: BriefGenerationPhase; expected: number }[] = [
    { phase: 'prompt', expected: 0 },
    { phase: 'model', expected: 1 },
    { phase: 'grounding', expected: 2 },
  ];

  it.each(cases)('puts $phase at step $expected', ({ phase, expected }) => {
    expect(phaseIndex(phase)).toBe(expected);
  });

  it('follows the pipeline order', () => {
    expect(phaseIndex('prompt')).toBeLessThan(phaseIndex('model'));
    expect(phaseIndex('model')).toBeLessThan(phaseIndex('grounding'));
  });
});

describe('generationStatusLine', () => {
  const cases: {
    label: string;
    input: Parameters<typeof generationStatusLine>[0];
    expected: string;
  }[] = [
    {
      label: 'names the section work while the prompt is built',
      input: { phase: 'prompt', label: 'OpenAI', model: 'gpt-6-luna' },
      expected: 'Preparing sections',
    },
    {
      label: 'names the provider and model while the model works',
      input: { phase: 'model', label: 'OpenAI', model: 'gpt-6-luna' },
      expected: 'Asking OpenAI, gpt-6-luna',
    },
    {
      label: 'drops a model that repeats the provider label',
      input: { phase: 'model', label: 'mock', model: 'mock' },
      expected: 'Asking mock',
    },
    {
      label: 'drops an empty model id',
      input: { phase: 'model', label: 'Anthropic', model: '  ' },
      expected: 'Asking Anthropic',
    },
    {
      label: 'trims the provider label and model id',
      input: { phase: 'model', label: ' OpenAI ', model: ' gpt-6-luna ' },
      expected: 'Asking OpenAI, gpt-6-luna',
    },
    {
      label: 'names the quote work while grounding',
      input: { phase: 'grounding', label: 'OpenAI', model: 'gpt-6-luna' },
      expected: 'Validating quotes',
    },
  ];

  it.each(cases)('$label', ({ input, expected }) => {
    expect(generationStatusLine(input)).toBe(expected);
  });

  it('changes between phases so the status region is not re-announced on a tick', () => {
    const lines = (['prompt', 'model', 'grounding'] as const).map((phase) =>
      generationStatusLine({ phase, label: 'OpenAI', model: 'gpt-6-luna' }),
    );
    expect(new Set(lines).size).toBe(3);
  });
});

describe('elapsedLabel', () => {
  const cases: { label: string; ms: number; expected: string }[] = [
    { label: 'starts at zero', ms: 0, expected: '0 s' },
    { label: 'rounds a part second down', ms: 999, expected: '0 s' },
    { label: 'counts whole seconds', ms: 1000, expected: '1 s' },
    { label: 'counts nine seconds', ms: 9000, expected: '9 s' },
    { label: 'floors a part second', ms: 9500, expected: '9 s' },
    { label: 'keeps the last second under a minute', ms: 59_999, expected: '59 s' },
    { label: 'pads the seconds past a minute', ms: 60_000, expected: '1 m 00 s' },
    { label: 'shows one minute and five seconds', ms: 65_000, expected: '1 m 05 s' },
    { label: 'keeps counting minutes', ms: 615_000, expected: '10 m 15 s' },
    { label: 'clamps a negative clock', ms: -5000, expected: '0 s' },
    { label: 'clamps a non-finite clock', ms: Number.NaN, expected: '0 s' },
    { label: 'clamps an infinite clock', ms: Number.POSITIVE_INFINITY, expected: '0 s' },
  ];

  it.each(cases)('$label', ({ ms, expected }) => {
    expect(elapsedLabel(ms)).toBe(expected);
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

describe('canUseLocalFallback', () => {
  const cases: { label: string; code: string | undefined; expected: boolean }[] = [
    { label: 'offers the local model when the key is missing', code: 'E_LLM_AUTH', expected: true },
    {
      label: 'does not switch on an unreadable key',
      code: 'E_LLM_PROVIDER',
      expected: false,
    },
    { label: 'does not switch on invalid settings', code: 'E_VALIDATION', expected: false },
    { label: 'does not switch without a code', code: undefined, expected: false },
    { label: 'does not switch on an unknown code', code: 'E_SOMETHING_ELSE', expected: false },
  ];

  it.each(cases)('$label', ({ code, expected }) => {
    expect(canUseLocalFallback(code)).toBe(expected);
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

describe('formatCostUsd', () => {
  const cases: { label: string; usd: number; expected: string }[] = [
    { label: 'shows zero as two decimals', usd: 0, expected: '$0.00' },
    { label: 'clamps a negative amount', usd: -1, expected: '$0.00' },
    { label: 'clamps a non-finite amount', usd: Number.NaN, expected: '$0.00' },
    { label: 'clamps an infinite amount', usd: Number.POSITIVE_INFINITY, expected: '$0.00' },
    { label: 'marks a sub-mill amount', usd: 0.0005, expected: '< $0.001' },
    { label: 'keeps three decimals under a dollar', usd: 0.031, expected: '$0.031' },
    { label: 'rounds under a dollar to three decimals', usd: 0.0184, expected: '$0.018' },
    { label: 'shows a dollar amount to two decimals', usd: 1.2, expected: '$1.20' },
    { label: 'groups thousands', usd: 1234.5, expected: '$1,234.50' },
    { label: 'rounds a large amount to cents', usd: 1_234_567.891, expected: '$1,234,567.89' },
  ];

  it.each(cases)('$label', ({ usd, expected }) => {
    expect(formatCostUsd(usd)).toBe(expected);
  });
});

describe('formatCostEstimate', () => {
  const known: CostEstimate = {
    kind: 'known',
    usd: 0.018,
    inputUsd: 0.003,
    outputUsd: 0.015,
    price: { inputPerMillionUsd: 3, outputPerMillionUsd: 15 },
  };

  const cases: { label: string; estimate: CostEstimate; expected: string }[] = [
    { label: 'prefixes a known estimate with a tilde', estimate: known, expected: '~$0.018' },
    { label: 'calls a local run free', estimate: { kind: 'local' }, expected: 'free (local)' },
    {
      label: 'names the subscription',
      estimate: { kind: 'subscription' },
      expected: 'included in subscription',
    },
    {
      label: 'says when no price is listed',
      estimate: { kind: 'unknown' },
      expected: 'price not listed',
    },
  ];

  it.each(cases)('$label', ({ estimate, expected }) => {
    expect(formatCostEstimate(estimate)).toBe(expected);
  });

  it('gives every kind distinct copy', () => {
    const lines = cases.map((entry) => formatCostEstimate(entry.estimate));
    expect(new Set(lines).size).toBe(cases.length);
  });
});

describe('costEstimateTitle', () => {
  const known: CostEstimate = {
    kind: 'known',
    usd: 0.018,
    inputUsd: 0.003,
    outputUsd: 0.015,
    price: { inputPerMillionUsd: 3, outputPerMillionUsd: 15 },
  };

  it('names both list prices and the as-of date for a known estimate', () => {
    const title = costEstimateTitle(known);

    expect(title).toBe(
      `Estimated list price: $3.00/M input, $15.00/M output (as of ${PRICING_AS_OF}). Actual billing may differ.`,
    );
    expect(title).toContain('$3.00');
    expect(title).toContain('$15.00');
    expect(title).toContain(PRICING_AS_OF);
  });

  it("uses the estimate's own price, not a hard-coded one", () => {
    const title = costEstimateTitle({
      kind: 'known',
      usd: 0.01,
      inputUsd: 0.005,
      outputUsd: 0.005,
      price: { inputPerMillionUsd: 0.8, outputPerMillionUsd: 4 },
    });

    expect(title).toContain('$0.80/M input, $4.00/M output');
  });

  it('explains a local run', () => {
    expect(costEstimateTitle({ kind: 'local' })).toBe('Runs on this machine; no API charge.');
  });

  it('explains the subscription', () => {
    expect(costEstimateTitle({ kind: 'subscription' })).toBe(
      'Included in the OpenCode Go subscription; no per-token charge.',
    );
  });

  it('explains a missing price', () => {
    expect(costEstimateTitle({ kind: 'unknown' })).toBe(
      'No list price is known for this model, so a cost cannot be estimated.',
    );
  });
});
