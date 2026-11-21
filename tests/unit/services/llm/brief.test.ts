import { describe, expect, it } from 'vitest';
import type { Brief } from '../../../../src/lib/brief/schema';
import type {
  CompletionRequest,
  CompletionResult,
  LlmProvider,
} from '../../../../src/services/llm/provider';
import { generateBrief } from '../../../../src/services/llm/brief';
import { createMockProvider } from '../../../../src/services/llm/mock';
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

function scriptedProvider(results: CompletionResult[]): ScriptedProvider {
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

  it('names the exact quote rule that failed', async () => {
    const bad = validBrief();
    bad.sections[0]!.claims[0]!.quotes[0]!.text = 'one two three four five';

    const { provider, requests } = scriptedProvider([
      { text: briefText(bad) },
      { text: briefText(validBrief()) },
    ]);

    const result = await generateBrief(provider, { source, sections });

    expect(requests[1]?.user).toContain(
      'E_BRIEF_QUOTE sections.0.claims.0.quotes.0.text: quote must be 6-25 words (got 5)',
    );
    expect(result.ok).toBe(true);
  });

  it('returns E_LLM_SCHEMA after a second failure and keeps both usages', async () => {
    const { provider, requests } = scriptedProvider([
      { text: '{"tldr": "bad', usage: { inputTokens: 120, outputTokens: 30 } },
      { text: 'still not json', usage: { inputTokens: 90, outputTokens: 10 } },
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

  it('defaults model and temperature and passes the abort signal', async () => {
    const { provider, requests } = scriptedProvider([{ text: briefText(validBrief()) }]);
    const controller = new AbortController();

    await generateBrief(provider, { source, sections, signal: controller.signal });

    expect(requests[0]?.model).toBe('mock');
    expect(requests[0]?.temperature).toBe(0);
    expect(requests[0]?.maxOutputTokens).toBe(4000);
    expect(requests[0]?.signal).toBe(controller.signal);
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

  it('rejects a brief whose section ids were never supplied', async () => {
    const unknown = validBrief();
    unknown.sections[0]!.sectionId = 's9';

    const { provider, requests } = scriptedProvider([
      { text: briefText(unknown) },
      { text: briefText(unknown) },
    ]);

    const result = await generateBrief(provider, { source, sections });

    expect(requests[1]?.user).toContain(
      'E_BRIEF_SECTION sections.0.sectionId: unknown section id "s9"',
    );
    expect(result.ok).toBe(false);
  });
});
