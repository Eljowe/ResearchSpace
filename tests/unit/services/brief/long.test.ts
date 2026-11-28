import { describe, expect, it } from 'vitest';
import { generateLongBrief } from '../../../../src/services/brief/long';
import type {
  CompletionRequest,
  CompletionResult,
  LlmProvider,
} from '../../../../src/services/llm/provider';
import { createMockProvider } from '../../../../src/services/llm/mock';
import { LlmProviderError } from '../../../../src/services/llm/errors';
import {
  SECTION_CHAR_BUDGET,
  TRUNCATION_MARKER,
  type BriefPromptSection,
} from '../../../../src/services/llm/prompts';
import { validBrief } from '../../brief/fixtures';

const S1_TEXT = 'We use sparse routing with a top two policy.';
const S2_TEXT = 'Sparse routing reduces the compute needed per token.';
const S3_TEXT = 'Gains hold across all three model sizes studied.';

const USAGE = { inputTokens: 2, outputTokens: 3 };

function section(id: string, text: string): BriefPromptSection {
  return { id, charStart: 0, charEnd: text.length, text };
}

const SECTIONS: BriefPromptSection[] = [
  section('s1', S1_TEXT),
  section('s2', S2_TEXT),
  section('s3', S3_TEXT),
];

/** One section answer: a summary and a single method claim quoting `quote`. */
function sectionAnswer(summary: string, quote: string): string {
  return JSON.stringify({
    summary,
    claims: [
      { text: 'The section describes its approach.', kind: 'method', quotes: [{ text: quote }] },
    ],
  });
}

/** The paper-level synthesis answer for the given kept section ids. */
function synthesisAnswer(ids: readonly string[]): string {
  return JSON.stringify({
    tldr: 'Sparse routing reduces compute across the model sizes studied.',
    sections: ids.map((sectionId) => ({
      sectionId,
      summary: 'This section covers the routing approach.',
      claims: [],
    })),
    terms: [{ term: 'sparse routing' }],
    openQuestions: [],
  });
}

interface ScriptedProvider {
  provider: LlmProvider;
  requests: CompletionRequest[];
}

function scriptedProvider(answers: readonly (string | CompletionResult)[]): ScriptedProvider {
  const mock = createMockProvider({ brief: validBrief() });
  const queue = [...answers];
  const requests: CompletionRequest[] = [];

  return {
    requests,
    provider: {
      id: 'mock',
      label: 'Scripted long provider',
      summarise: (request) => mock.summarise(request),
      chat: (request) => mock.chat(request),
      complete: async (request) => {
        requests.push(request);
        const next = queue.shift();
        if (next === undefined) throw new Error('provider script exhausted');
        return typeof next === 'string' ? { text: next, usage: USAGE, finishReason: 'stop' } : next;
      },
    },
  };
}

function source() {
  return { title: 'Routing at Scale', abstract: null };
}

describe('generateLongBrief', () => {
  it('makes one call per section plus one synthesis', async () => {
    const script = scriptedProvider([
      sectionAnswer('The method uses sparse routing.', S1_TEXT),
      sectionAnswer('Sparse routing lowers compute.', S2_TEXT),
      sectionAnswer('Gains hold across sizes.', S3_TEXT),
      synthesisAnswer(['s1', 's2', 's3']),
    ]);

    const result = await generateLongBrief(script.provider, {
      source: source(),
      sections: SECTIONS,
      model: 'mock-model',
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(script.requests).toHaveLength(4);
    expect(result.value.brief.sections).toHaveLength(3);
    expect(result.value.brief.sections.map((entry) => entry.sectionId)).toEqual(['s1', 's2', 's3']);
    expect(result.value.brief.sections.map((entry) => entry.claims[0]?.id)).toEqual([
      's1:c1',
      's2:c1',
      's3:c1',
    ]);
    expect(
      new Set(result.value.brief.sections.flatMap((entry) => entry.claims.map((claim) => claim.id)))
        .size,
    ).toBe(3);
    expect(result.value.promptVersion).toBe('brief-long@1');
    expect(result.value.attempts).toBe(4);
    expect(result.value.usage).toEqual({ inputTokens: 8, outputTokens: 12 });
    expect(result.value.skipped).toEqual([]);
  });

  it('skips a section that fails twice and keeps the rest', async () => {
    const script = scriptedProvider([
      sectionAnswer('The method uses sparse routing.', S1_TEXT),
      'not json',
      'still not json',
      sectionAnswer('Gains hold across sizes.', S3_TEXT),
      synthesisAnswer(['s1', 's3']),
    ]);

    const result = await generateLongBrief(script.provider, {
      source: source(),
      sections: SECTIONS,
      model: 'mock-model',
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.brief.sections.map((entry) => entry.sectionId)).toEqual(['s1', 's3']);
    expect(result.value.skipped).toEqual([{ sectionId: 's2', code: 'E_BRIEF_SCHEMA' }]);
    expect(script.requests).toHaveLength(5);
    expect(result.value.usage).toEqual({ inputTokens: 10, outputTokens: 15 });
    expect(result.value.attempts).toBe(5);
  });

  it('skips a length-stopped section without retrying it', async () => {
    const script = scriptedProvider([
      sectionAnswer('The method uses sparse routing.', S1_TEXT),
      { text: '{"summary":"cut', usage: USAGE, finishReason: 'length' },
      sectionAnswer('Gains hold across sizes.', S3_TEXT),
      synthesisAnswer(['s1', 's3']),
    ]);

    const result = await generateLongBrief(script.provider, {
      source: source(),
      sections: SECTIONS,
      model: 'mock-model',
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(script.requests).toHaveLength(4);
    expect(result.value.brief.sections.map((entry) => entry.sectionId)).toEqual(['s1', 's3']);
    expect(result.value.skipped).toEqual([{ sectionId: 's2', code: 'E_LLM_TRUNCATED' }]);
    expect(result.value.usage).toEqual({ inputTokens: 8, outputTokens: 12 });
    expect(result.value.attempts).toBe(4);
  });

  it('carries the usage of finished sections when a later call throws', async () => {
    const mock = createMockProvider({ brief: validBrief() });
    let call = 0;
    const provider: LlmProvider = {
      id: 'mock',
      label: 'Scripted failing provider',
      summarise: (request) => mock.summarise(request),
      chat: (request) => mock.chat(request),
      complete: async () => {
        call += 1;
        if (call === 1) {
          return {
            text: sectionAnswer('The method uses sparse routing.', S1_TEXT),
            usage: { inputTokens: 5, outputTokens: 2 },
            finishReason: 'stop',
          };
        }
        throw new LlmProviderError('E_LLM_UPSTREAM', 'The provider request did not complete.');
      },
    };

    let caught: unknown;
    try {
      await generateLongBrief(provider, {
        source: source(),
        sections: SECTIONS,
        model: 'mock-model',
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(LlmProviderError);
    if (!(caught instanceof LlmProviderError)) return;
    expect(caught.usage).toEqual({ inputTokens: 5, outputTokens: 2 });
  });

  it('fails as E_BRIEF_INPUT when every section is skipped', async () => {
    const script = scriptedProvider([
      'not json',
      'not json',
      'not json',
      'not json',
      'not json',
      'not json',
    ]);

    const result = await generateLongBrief(script.provider, {
      source: source(),
      sections: SECTIONS,
      model: 'mock-model',
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('E_BRIEF_INPUT');
    expect(result.error.attempts).toBe(6);
    expect(result.error.usage).toEqual({ inputTokens: 12, outputTokens: 18 });
  });

  it('never prompts a references section', async () => {
    const script = scriptedProvider([
      sectionAnswer('The method uses sparse routing.', S1_TEXT),
      sectionAnswer('Gains hold across sizes.', S3_TEXT),
      synthesisAnswer(['s1', 's3']),
    ]);

    const result = await generateLongBrief(script.provider, {
      source: source(),
      sections: [
        section('s1', S1_TEXT),
        { ...section('s2', S2_TEXT), kind: 'references' },
        section('s3', S3_TEXT),
      ],
      model: 'mock-model',
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(script.requests).toHaveLength(3);
    expect(result.value.brief.sections.map((entry) => entry.sectionId)).toEqual(['s1', 's3']);
    expect(result.value.skipped).toEqual([]);
  });

  it('records the truncation of an over-budget section prompt', async () => {
    const longText = `${S1_TEXT} ${'padding text '.repeat(1_000)}`;
    expect(longText.length).toBeGreaterThan(SECTION_CHAR_BUDGET);

    const sections = [section('s1', longText), section('s2', S2_TEXT), section('s3', S3_TEXT)];
    const script = scriptedProvider([
      sectionAnswer('The method uses sparse routing.', S1_TEXT),
      sectionAnswer('Sparse routing lowers compute.', S2_TEXT),
      sectionAnswer('Gains hold across sizes.', S3_TEXT),
      synthesisAnswer(['s1', 's2', 's3']),
    ]);

    const result = await generateLongBrief(script.provider, {
      source: source(),
      sections,
      model: 'mock-model',
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.truncation).toEqual([
      {
        sectionId: 's1',
        charsSent: SECTION_CHAR_BUDGET - TRUNCATION_MARKER.length,
        charsTotal: longText.length,
      },
    ]);
  });

  it('keeps an abstract section and prompts it first', async () => {
    const ABSTRACT_TEXT = 'The paper routes tokens sparsely across model sizes.';
    const script = scriptedProvider([
      sectionAnswer('The paper studies sparse routing.', ABSTRACT_TEXT),
      sectionAnswer('The method uses sparse routing.', S1_TEXT),
      sectionAnswer('Sparse routing lowers compute.', S2_TEXT),
      synthesisAnswer(['s0', 's1', 's2']),
    ]);

    const result = await generateLongBrief(script.provider, {
      source: source(),
      sections: [
        { ...section('s0', ABSTRACT_TEXT), kind: 'abstract', role: 'abstract' },
        { ...section('s1', S1_TEXT), role: 'introduction' },
        { ...section('s2', S2_TEXT), role: 'method' },
      ],
      model: 'mock-model',
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(script.requests).toHaveLength(4);
    expect(result.value.brief.sections.map((entry) => entry.sectionId)).toEqual(['s0', 's1', 's2']);
  });

  it('leaves an annex section out by its back-matter role', async () => {
    const script = scriptedProvider([
      sectionAnswer('The method uses sparse routing.', S1_TEXT),
      sectionAnswer('Gains hold across sizes.', S3_TEXT),
      synthesisAnswer(['s1', 's3']),
    ]);

    const result = await generateLongBrief(script.provider, {
      source: source(),
      sections: [
        { ...section('s1', S1_TEXT), role: 'method' },
        { ...section('s2', S2_TEXT), kind: 'annex', role: 'back-matter' },
        { ...section('s3', S3_TEXT), role: 'results' },
      ],
      model: 'mock-model',
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(script.requests).toHaveLength(3);
    expect(result.value.brief.sections.map((entry) => entry.sectionId)).toEqual(['s1', 's3']);
    expect(result.value.skipped).toEqual([]);
  });

  it('keeps every section when back matter would drop more than 60% of the text', async () => {
    // 45 body characters against roughly 450 reference characters: the guard
    // refuses to drop, so the references are prompted like any other section.
    const REFERENCE_TEXT = `References list the prior work in full. ${'More entries follow. '.repeat(20)}`;
    const script = scriptedProvider([
      sectionAnswer('The method uses sparse routing.', S1_TEXT),
      sectionAnswer(
        'The references list the prior work.',
        'References list the prior work in full.',
      ),
      synthesisAnswer(['s1', 's2']),
    ]);

    const result = await generateLongBrief(script.provider, {
      source: source(),
      sections: [
        { ...section('s1', S1_TEXT), role: 'introduction' },
        { ...section('s2', REFERENCE_TEXT), kind: 'references', role: 'back-matter' },
      ],
      model: 'mock-model',
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(script.requests).toHaveLength(3);
    expect(result.value.brief.sections.map((entry) => entry.sectionId)).toEqual(['s1', 's2']);
  });
});
