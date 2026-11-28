import { describe, expect, it } from 'vitest';
import type { Brief } from '../../../../src/lib/brief/schema';
import { errorMessage } from '../../../../src/lib/errors';
import type {
  CompletionRequest,
  CompletionResult,
  LlmProvider,
  PromptBudget,
} from '../../../../src/services/llm/provider';
import {
  DEFAULT_MAX_OUTPUT_TOKENS,
  LOCAL_BRIEF_SYSTEM_PROMPT,
  generateBrief,
  type BriefGenerationCode,
} from '../../../../src/services/llm/brief';
import { LOCAL_PROMPT_VERSION, buildBriefPrompt } from '../../../../src/services/llm/prompts';
import { createMockProvider } from '../../../../src/services/llm/mock';
import { LlmProviderError } from '../../../../src/services/llm/errors';
import { validBrief } from '../../brief/fixtures';

const source = {
  title: 'Routing at Scale',
  authors: ['Ada Lovelace'],
  year: 2024,
};

const sections = [
  {
    id: 's1',
    charStart: 0,
    charEnd: 140,
    text: 'We use sparse routing with a top two policy on every token.',
  },
  {
    id: 's2',
    charStart: 140,
    charEnd: 320,
    text: 'Gains hold across all three model sizes studied in this work.',
  },
];

interface ScriptedProvider {
  provider: LlmProvider;
  requests: CompletionRequest[];
}

function scriptedProvider(
  results: CompletionResult[],
  promptBudget?: PromptBudget,
  promptProfile?: 'local',
): ScriptedProvider {
  const requests: CompletionRequest[] = [];
  const queue = [...results];

  const provider: LlmProvider = {
    id: 'mock',
    label: 'Scripted test provider',
    summarise: async (): Promise<Brief> => validBrief(),
    chat: async (): Promise<string> => 'not used',
    complete: async (request): Promise<CompletionResult> => {
      requests.push(request);
      const next = queue.shift();
      if (next === undefined) throw new Error('provider script exhausted');
      return next;
    },
    ...(promptBudget === undefined ? {} : { promptBudget }),
    ...(promptProfile === undefined ? {} : { promptProfile }),
  };

  return { provider, requests };
}

function briefText(brief: Brief): string {
  return JSON.stringify(brief);
}

describe('generateBrief', () => {
  it('accepts a valid first completion without retrying', async () => {
    const { provider, requests } = scriptedProvider([
      { text: briefText(validBrief()), usage: { inputTokens: 120, outputTokens: 30 } },
    ]);

    const result = await generateBrief(provider, {
      source,
      sections,
      model: 'test-model',
    });

    expect(requests).toHaveLength(1);
    expect(requests[0]?.model).toBe('test-model');
    expect(requests[0]?.temperature).toBe(0);
    expect(requests[0]?.system).toContain('STRICT JSON');
    expect(requests[0]?.user).toContain('Routing at Scale');
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.attempts).toBe(1);
      expect(result.value.usage).toEqual({ inputTokens: 120, outputTokens: 30 });
      expect(result.value.brief.sections).toHaveLength(2);
    }
  });

  it('retries once with every validation issue named in the turn', async () => {
    const { provider, requests } = scriptedProvider([
      { text: 'not json at all', usage: { inputTokens: 120, outputTokens: 30 } },
      { text: briefText(validBrief()), usage: { inputTokens: 80, outputTokens: 20 } },
    ]);

    const result = await generateBrief(provider, { source, sections });

    expect(requests).toHaveLength(2);
    expect(requests[1]?.user).toContain('Your previous output failed validation:');
    expect(requests[1]?.user).toContain('E_BRIEF_SCHEMA');
    expect(requests[1]?.user.startsWith(requests[0]?.user ?? '')).toBe(true);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.attempts).toBe(2);
      expect(result.value.usage).toEqual({ inputTokens: 200, outputTokens: 50 });
    }
  });

  it('names the exact quote rule that failed when the loss forces a retry', async () => {
    // One short quote is salvaged; losing two of the three claims is not, so the
    // retry still has to name the rule verbatim for the model.
    const bad = validBrief();
    bad.sections[0]!.claims[0]!.quotes[0]!.text = 'one two three four five';
    bad.sections[1]!.claims[0]!.quotes[0]!.text = 'three model sizes studied here';

    const { provider, requests } = scriptedProvider([
      { text: briefText(bad) },
      { text: briefText(validBrief()) },
    ]);

    const result = await generateBrief(provider, { source, sections });

    expect(requests).toHaveLength(2);
    expect(requests[1]?.user).toContain(
      'E_BRIEF_QUOTE sections.0.claims.0.quotes.0.text: quote must be 6-60 words (got 5)',
    );
    expect(result.ok).toBe(true);
  });

  it('returns E_LLM_SCHEMA after a second failure and keeps both usages', async () => {
    const { provider, requests } = scriptedProvider([
      {
        text: '{"tldr": "bad',
        usage: { inputTokens: 120, outputTokens: 30 },
        finishReason: 'stop',
      },
      {
        text: 'still not json',
        usage: { inputTokens: 90, outputTokens: 10 },
        finishReason: 'stop',
      },
    ]);

    const result = await generateBrief(provider, { source, sections });

    expect(requests).toHaveLength(2);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('E_LLM_SCHEMA');
      expect(result.error.attempts).toBe(2);
      expect(result.error.usage).toEqual({ inputTokens: 210, outputTokens: 40 });
      expect(result.error.issues.length).toBeGreaterThan(0);
      expect(result.error.issues[0]?.code).toBe('E_BRIEF_SCHEMA');
      expect(result.error.message).not.toContain('still not json');
    }
  });

  it('attaches the first attempt usage when the retry call throws', async () => {
    // LLM-06: a failed retry still spent the first attempt's tokens.
    const { provider, requests } = scriptedProvider([]);
    const first = { text: 'not json at all', usage: { inputTokens: 120, outputTokens: 30 } };
    const failing: LlmProvider = {
      ...provider,
      complete: async (request) => {
        requests.push(request);
        if (requests.length === 1) return { ...first, finishReason: 'stop' };
        throw new LlmProviderError('E_LLM_UPSTREAM', 'The provider request did not complete.');
      },
    };

    let caught: unknown;
    try {
      await generateBrief(failing, { source, sections });
    } catch (error) {
      caught = error;
    }

    expect(requests).toHaveLength(2);
    expect(caught).toBeInstanceOf(LlmProviderError);
    if (!(caught instanceof LlmProviderError)) return;
    expect(caught.code).toBe('E_LLM_UPSTREAM');
    expect(caught.usage).toEqual({ inputTokens: 120, outputTokens: 30 });
  });

  it('defaults model and temperature and passes the abort signal', async () => {
    const { provider, requests } = scriptedProvider([{ text: briefText(validBrief()) }]);
    const controller = new AbortController();

    await generateBrief(provider, { source, sections, signal: controller.signal });

    expect(requests[0]?.model).toBe('mock');
    expect(requests[0]?.temperature).toBe(0);
    expect(requests[0]?.maxOutputTokens).toBe(12_000);
    expect(requests[0]?.maxOutputTokens).toBe(DEFAULT_MAX_OUTPUT_TOKENS);
    expect(requests[0]?.signal).toBe(controller.signal);
  });

  it('falls back to the provider model when the caller names none', async () => {
    // LLM-02: the provider id ("anthropic", "openai") is not a model name; a
    // caller with no model of its own must use the configured one.
    const { provider, requests } = scriptedProvider([{ text: briefText(validBrief()) }]);
    const configured: LlmProvider = { ...provider, model: 'claude-sonnet-4-6' };

    await generateBrief(configured, { source, sections });

    expect(requests[0]?.model).toBe('claude-sonnet-4-6');
  });

  it('drives the mock provider through its invalid-once retry mode', async () => {
    const provider = createMockProvider({
      mode: 'invalid-once',
      usage: { inputTokens: 10, outputTokens: 5 },
    });

    const result = await generateBrief(provider, { source, sections });

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.attempts).toBe(2);
      expect(result.value.usage).toEqual({ inputTokens: 20, outputTokens: 10 });
      expect(result.value.brief.sections[0]?.sectionId).toBe('s1');
    }
  });

  it('marks an over-budget section and still generates', async () => {
    const longText = 'c'.repeat(20_000);
    const { provider, requests } = scriptedProvider([
      { text: briefText(validBrief()), usage: { inputTokens: 1, outputTokens: 1 } },
    ]);

    const result = await generateBrief(provider, {
      source,
      sections: [
        { id: 's1', charStart: 0, charEnd: longText.length, text: longText },
        { id: 's2', charStart: longText.length, charEnd: longText.length + 10, text: 'Short.' },
      ],
    });

    expect(requests[0]?.user).toContain('[truncated]');
    expect(result.ok).toBe(true);
  });

  it('drops a section whose id was never supplied instead of failing the brief', async () => {
    const unknown = validBrief();
    unknown.sections[0]!.sectionId = 's9';

    const { provider, requests } = scriptedProvider([
      { text: briefText(unknown) },
      { text: briefText(unknown) },
    ]);

    const result = await generateBrief(provider, { source, sections });

    // A lost section is not "little loss", so the retry still runs and names
    // the id; both attempts salvage to the one known section.
    expect(requests).toHaveLength(2);
    expect(requests[1]?.user).toContain(
      'E_BRIEF_SECTION sections.0.sectionId: unknown section id "s9"',
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.brief.sections.map((section) => section.sectionId)).toEqual(['s2']);
  });

  it('returns E_LLM_SCHEMA when every section id was never supplied', async () => {
    const unknown = validBrief();
    unknown.sections[0]!.sectionId = 's8';
    unknown.sections[1]!.sectionId = 's9';

    const { provider, requests } = scriptedProvider([
      { text: briefText(unknown) },
      { text: briefText(unknown) },
    ]);

    const result = await generateBrief(provider, { source, sections });

    expect(requests).toHaveLength(2);
    expect(requests[1]?.user).toContain(
      'E_BRIEF_SECTION sections.0.sectionId: unknown section id "s8"',
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('E_LLM_SCHEMA');
    expect(result.error.issues.length).toBeGreaterThan(0);
  });

  it('re-tags a result in an introduction as a claim without a second call', async () => {
    const quote = 'We analysed 12 models in total across the benchmark';
    const candidate: Brief = {
      ...validBrief(),
      sections: [
        {
          sectionId: 's1',
          summary: 'The introduction motivates the study and its scale.',
          claims: [
            {
              id: 'c1',
              text: 'The study analyses twelve models.',
              kind: 'result',
              metric: 'models',
              value: '12',
              quotes: [{ text: quote }],
            },
          ],
        },
      ],
    };
    const { provider, requests } = scriptedProvider([
      { text: briefText(candidate), usage: { inputTokens: 100, outputTokens: 20 } },
    ]);

    const result = await generateBrief(provider, {
      source,
      sections: [
        { id: 's1', role: 'introduction', charStart: 0, charEnd: quote.length, text: quote },
      ],
      groundingText: quote,
    });

    // The label was wrong, not the evidence: one call is enough.
    expect(requests).toHaveLength(1);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const claim = result.value.brief.sections[0]?.claims[0];
    expect(claim?.kind).toBe('claim');
    expect(claim?.metric).toBeUndefined();
    expect(claim?.value).toBeUndefined();
    expect(result.value.brief.warnings).toContain('Section s1: 1 result claim re-tagged as claim.');
  });

  it('returns E_LLM_TRUNCATED without retrying when the first answer is cut off', async () => {
    const { provider, requests } = scriptedProvider([
      {
        text: '{"tldr": "cut off midway',
        usage: { inputTokens: 120, outputTokens: 30 },
        finishReason: 'length',
      },
    ]);

    const result = await generateBrief(provider, { source, sections });

    expect(requests).toHaveLength(1);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('E_LLM_TRUNCATED');
      expect(result.error.attempts).toBe(1);
      expect(result.error.usage).toEqual({ inputTokens: 120, outputTokens: 30 });
      expect(result.error.issues.length).toBeGreaterThan(0);
      expect(result.error.message).toContain('cut off at the output limit');
      expect(result.error.message).toContain('larger output budget');
    }
  });

  it('accepts a valid brief even when the provider reports a length stop', async () => {
    const { provider, requests } = scriptedProvider([
      {
        text: briefText(validBrief()),
        usage: { inputTokens: 100, outputTokens: 40 },
        finishReason: 'length',
      },
    ]);

    const result = await generateBrief(provider, { source, sections });

    expect(requests).toHaveLength(1);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.attempts).toBe(1);
      expect(result.value.brief.sections).toHaveLength(2);
    }
  });

  it('returns E_LLM_TRUNCATED when only the retry is cut off', async () => {
    const { provider, requests } = scriptedProvider([
      { text: 'not json at all', usage: { inputTokens: 120, outputTokens: 30 } },
      {
        text: '{"tldr": "still cut off',
        usage: { inputTokens: 90, outputTokens: 10 },
        finishReason: 'length',
      },
    ]);

    const result = await generateBrief(provider, { source, sections });

    expect(requests).toHaveLength(2);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('E_LLM_TRUNCATED');
      expect(result.error.attempts).toBe(2);
      expect(result.error.usage).toEqual({ inputTokens: 210, outputTokens: 40 });
    }
  });

  it('uses a provider prompt budget for section size and output tokens', async () => {
    const { provider, requests } = scriptedProvider(
      [{ text: briefText(validBrief()), usage: { inputTokens: 1, outputTokens: 1 } }],
      { sectionCharBudget: 2000, maxOutputTokens: 2500 },
    );
    const longText = 'd'.repeat(5_000);

    const result = await generateBrief(provider, {
      source,
      sections: [
        { id: 's1', charStart: 0, charEnd: longText.length, text: longText },
        { id: 's2', charStart: longText.length, charEnd: longText.length + 10, text: 'Short.' },
      ],
    });

    expect(requests).toHaveLength(1);
    expect(requests[0]?.maxOutputTokens).toBe(2500);
    expect(requests[0]?.user).toContain('Each section is capped at 2000 characters');
    expect(requests[0]?.user).toContain('[truncated]');
    expect(result.ok).toBe(true);
  });

  it('keeps the uniform 12000 prompt when every section fits the default budget', async () => {
    const { provider, requests } = scriptedProvider([
      { text: briefText(validBrief()), usage: { inputTokens: 1, outputTokens: 1 } },
    ]);

    const result = await generateBrief(provider, { source, sections });

    const uniform = buildBriefPrompt({ source, sections, sectionCharBudget: 12_000 });
    expect(requests[0]?.user).toBe(uniform.prompt);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.truncation).toEqual([]);
  });

  it('shares the total budget between twenty oversized sections', async () => {
    const text = 'x'.repeat(15_000);
    const manySections = Array.from({ length: 20 }, (_, index) => ({
      id: `s${index + 1}`,
      charStart: index * text.length,
      charEnd: (index + 1) * text.length,
      text,
    }));
    const { provider, requests } = scriptedProvider([
      { text: briefText(validBrief()), usage: { inputTokens: 1, outputTokens: 1 } },
    ]);

    const result = await generateBrief(provider, { source, sections: manySections });

    expect(requests[0]?.user).toContain('Sections may be shortened');
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.truncation).toHaveLength(20);
    for (const entry of result.value.truncation) {
      // 96,000 budget: 2,000 floor plus a proportional share, never the old cap.
      expect(entry.charsSent).toBeGreaterThan(4_000);
      expect(entry.charsSent).toBeLessThan(12_000);
      expect(entry.charsTotal).toBe(15_000);
    }
  });

  it('refuses a set of sections whose floors alone exceed the budget', async () => {
    const text = 'y'.repeat(3_000);
    const tooMany = Array.from({ length: 50 }, (_, index) => ({
      id: `s${index + 1}`,
      charStart: index * text.length,
      charEnd: (index + 1) * text.length,
      text,
    }));
    const { provider, requests } = scriptedProvider([
      { text: briefText(validBrief()), usage: { inputTokens: 1, outputTokens: 1 } },
    ]);

    await expect(generateBrief(provider, { source, sections: tooMany })).rejects.toMatchObject({
      code: 'E_LLM_CONTEXT',
    });
    expect(requests).toHaveLength(0);
  });

  it('preflights the assembled prompt against a small provider context', async () => {
    const text = 'z'.repeat(10_000);
    const { provider, requests } = scriptedProvider([{ text: briefText(validBrief()) }], {
      contextTokens: 15_000,
    });

    await expect(
      generateBrief(provider, {
        source,
        sections: [
          { id: 's1', charStart: 0, charEnd: text.length, text },
          { id: 's2', charStart: text.length, charEnd: text.length * 2, text },
        ],
      }),
    ).rejects.toMatchObject({ code: 'E_LLM_CONTEXT' });
    expect(requests).toHaveLength(0);
  });

  it('maps E_LLM_TRUNCATED to an actionable sentence', () => {
    const code: BriefGenerationCode = 'E_LLM_TRUNCATED';

    const sentence = errorMessage({ code });

    expect(sentence).toContain('output limit');
    expect(sentence).toContain('larger output budget');
    expect(sentence).not.toContain(code);
  });
});

describe('generateBrief local profile', () => {
  function localAnswer(): Record<string, unknown> {
    return {
      tldr: 'Sparse routing cuts compute without losing accuracy.',
      sections: [
        {
          sectionId: 's1',
          summary: 'The method routes each token to two experts.',
          claims: [{ id: 'c1', text: 'Each token uses two experts.', kind: 'method', cites: [1] }],
        },
        {
          sectionId: 's2',
          summary: 'The results hold across model sizes.',
          claims: [
            { id: 'c2', text: 'Gains hold across all three sizes.', kind: 'result', cites: [1] },
          ],
        },
      ],
      terms: [],
      openQuestions: [],
    };
  }

  it('copies the cited sentences into quotes and reports the local version', async () => {
    const { provider, requests } = scriptedProvider(
      [{ text: JSON.stringify(localAnswer()), usage: { inputTokens: 40, outputTokens: 20 } }],
      undefined,
      'local',
    );

    const result = await generateBrief(provider, { source, sections });

    expect(requests[0]?.system).toBe(LOCAL_BRIEF_SYSTEM_PROMPT);
    expect(requests[0]?.user).toContain(
      '[1] We use sparse routing with a top two policy on every token.',
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.promptVersion).toBe(LOCAL_PROMPT_VERSION);
    expect(result.value.promptVersion).toBe('brief-local@2');
    expect(result.value.brief.sections[0]?.claims[0]?.quotes).toEqual([
      { text: 'We use sparse routing with a top two policy on every token.' },
    ]);
    expect(result.value.brief.sections[1]?.claims[0]?.quotes).toEqual([
      { text: 'Gains hold across all three model sizes studied in this work.' },
    ]);
  });

  it('asks the retry turn for cites, not quote text', async () => {
    const { provider, requests } = scriptedProvider(
      [
        { text: 'not json at all', usage: { inputTokens: 10, outputTokens: 5 } },
        { text: JSON.stringify(localAnswer()) },
      ],
      undefined,
      'local',
    );

    const result = await generateBrief(provider, { source, sections });

    expect(requests).toHaveLength(2);
    expect(requests[1]?.user).toContain('Your previous output failed validation:');
    expect(requests[1]?.user).toContain(
      'cites must list 1-3 sentence numbers shown in that section',
    );
    expect(requests[1]?.user.startsWith(requests[0]?.user ?? '')).toBe(true);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.attempts).toBe(2);
  });

  it('merges a five-word cited sentence with the next before validation', async () => {
    const text = 'Sparse routing saves much compute. Each token visits two experts in the model.';
    const answer = {
      tldr: 'Sparse routing saves compute.',
      sections: [
        {
          sectionId: 's1',
          summary: 'The method routes tokens to experts.',
          claims: [
            { id: 'c1', text: 'Each token visits two experts.', kind: 'method', cites: [1] },
          ],
        },
      ],
      terms: [],
      openQuestions: [],
    };
    const { provider } = scriptedProvider([{ text: JSON.stringify(answer) }], undefined, 'local');

    const result = await generateBrief(provider, {
      source,
      sections: [{ id: 's1', charStart: 0, charEnd: text.length, text }],
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.brief.sections[0]?.claims[0]?.quotes[0]?.text).toBe(
      'Sparse routing saves much compute. Each token visits two experts in the model.',
    );
  });
});
