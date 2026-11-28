import { describe, expect, it } from 'vitest';
import {
  MAX_OPEN_QUESTIONS,
  MAX_TERMS,
  TLDR_MAX_WORDS,
  briefSchema,
  type Brief,
} from '../../../../src/lib/brief/schema';
import { splitSentences, wordCount } from '../../../../src/lib/text/sentences';
import { LOCAL_BRIEF_SYSTEM_PROMPT } from '../../../../src/services/llm/brief';
import type {
  CompletionRequest,
  CompletionResult,
  LlmProvider,
  PromptBudget,
} from '../../../../src/services/llm/provider';
import { LOCAL_SYNTHESIS_MAX_OUTPUT_TOKENS } from '../../../../src/services/llm/prompts';
import {
  LOCAL_SYNTHESIS_SYSTEM_PROMPT,
  generateLocalBrief,
} from '../../../../src/services/brief/local';

const source = {
  title: 'Routing at Scale',
  authors: ['Ada Lovelace'],
  year: 2024,
};

const ONE =
  'We use sparse routing with a top two policy on every token. ' +
  'Sparse routing reduces the compute needed per token.';
const TWO =
  'Gains hold across all three model sizes studied in this work. ' +
  'The method keeps accuracy steady across runs.';

const sections = [
  { id: 's1', charStart: 0, charEnd: ONE.length, text: ONE },
  { id: 's2', charStart: ONE.length + 1, charEnd: ONE.length + 1 + TWO.length, text: TWO },
];

const sectionTldr = 'A per-section tldr.';

interface ScriptedProvider {
  provider: LlmProvider;
  requests: CompletionRequest[];
}

const DEFAULT_BUDGET: PromptBudget = { sectionCharBudget: 2000, maxOutputTokens: 300 };

function scriptedProvider(
  results: readonly CompletionResult[],
  promptBudget: PromptBudget = DEFAULT_BUDGET,
): ScriptedProvider {
  const requests: CompletionRequest[] = [];
  const queue = [...results];

  const provider: LlmProvider = {
    id: 'mock',
    label: 'Local test provider',
    promptProfile: 'local',
    promptBudget,
    summarise: async (): Promise<Brief> => {
      throw new Error('summarise is not used by the local runner');
    },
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

interface SectionAnswerInput {
  sectionId: string;
  summary: string;
  claims: ReadonlyArray<{
    id: string;
    text: string;
    kind: 'method' | 'result' | 'claim' | 'limitation';
    cites: readonly number[];
    metric?: string;
    value?: string;
    comparison?: string;
  }>;
  terms?: ReadonlyArray<{ term: string; definition?: string }>;
  openQuestions?: readonly string[];
  tldr?: string;
}

function sectionAnswer(input: SectionAnswerInput): string {
  return JSON.stringify({
    tldr: input.tldr ?? sectionTldr,
    sections: [
      {
        sectionId: input.sectionId,
        summary: input.summary,
        claims: input.claims,
      },
    ],
    terms: input.terms ?? [],
    openQuestions: input.openQuestions ?? [],
  });
}

function completion(text: string, inputTokens = 10, outputTokens = 5): CompletionResult {
  return { text, usage: { inputTokens, outputTokens }, finishReason: 'stop' };
}

const S1_TERMS = [
  { term: 'Sparse Routing', definition: 'First definition.' },
  { term: 'Expert', definition: 'One network in the mixture.' },
  { term: 'Top Two', definition: 'Two experts per token.' },
  { term: 'Token', definition: 'A unit of text.' },
  { term: 'Router', definition: 'The gate that picks experts.' },
];

const S2_TERMS = [
  { term: 'sparse routing', definition: 'A later duplicate.' },
  { term: 'Model Size', definition: 'Parameter count.' },
  { term: 'Accuracy', definition: 'Correctness of the output.' },
  { term: 'Compute', definition: 'Work per token.' },
  { term: 'Gain', definition: 'Improvement over a baseline.' },
  { term: 'Baseline', definition: 'The dense reference model.' },
];

const S1_QUESTIONS = ['What happens at larger scale?', 'Does routing hurt accuracy?'];

const S2_QUESTIONS = [
  'what happens at larger scale?',
  'How many experts are needed?',
  'Is the gain stable?',
  'Does training cost rise?',
  'Does inference cost fall?',
];

describe('generateLocalBrief', () => {
  it('runs one call per section plus one synthesis call and merges in input order', async () => {
    const { provider, requests } = scriptedProvider([
      completion(
        sectionAnswer({
          sectionId: 's1',
          summary: 'The method routes tokens sparsely.',
          claims: [
            { id: 'c1', text: 'Routing is sparse.', kind: 'method', cites: [1] },
            { id: 'c2', text: 'Compute falls.', kind: 'claim', cites: [2] },
          ],
          terms: S1_TERMS,
          openQuestions: S1_QUESTIONS,
          tldr: 'Per-section tldr one.',
        }),
        10,
        5,
      ),
      completion(
        sectionAnswer({
          sectionId: 's2',
          summary: 'Results hold across model sizes.',
          claims: [{ id: 'c1', text: 'Gains hold.', kind: 'claim', cites: [1] }],
          terms: S2_TERMS,
          openQuestions: S2_QUESTIONS,
          tldr: 'Per-section tldr two.',
        }),
        20,
        10,
      ),
      completion(
        JSON.stringify({
          tldr: 'The paper routes tokens sparsely and keeps accuracy across model sizes.',
          overview: {
            contribution: 'A sparse routing policy for large models.',
            researchQuestion: 'Can sparse routing cut compute without losing accuracy?',
            studyType: 'system',
            dataAndSetting: null,
          },
          tags: ['empirical', 'Routing'],
        }),
        30,
        15,
      ),
    ]);

    const result = await generateLocalBrief(provider, {
      source,
      sections,
      model: 'mock-model',
    });

    expect(result.ok).toBe(true);
    expect(requests).toHaveLength(3);
    expect(requests[0]?.system).toBe(LOCAL_BRIEF_SYSTEM_PROMPT);
    expect(requests[0]?.user).toContain('## id: s1');
    expect(requests[0]?.user).not.toContain('## id: s2');
    expect(requests[1]?.user).toContain('## id: s2');
    expect(requests[1]?.user).not.toContain('## id: s1');
    expect(requests[2]?.system).toBe(LOCAL_SYNTHESIS_SYSTEM_PROMPT);
    expect(requests[2]?.maxOutputTokens).toBe(LOCAL_SYNTHESIS_MAX_OUTPUT_TOKENS);
    expect(requests[2]?.temperature).toBe(0);
    expect(requests[2]?.user).toContain('Routing at Scale');
    expect(requests[2]?.user).toContain('The method routes tokens sparsely.');
    expect(requests[2]?.user).toContain('Results hold across model sizes.');

    if (!result.ok) return;
    const { brief } = result.value;

    expect(brief.sections.map((section) => section.sectionId)).toEqual(['s1', 's2']);
    expect(brief.sections[0]?.claims.map((claim) => claim.id)).toEqual(['s1:c1', 's1:c2']);
    expect(brief.sections[1]?.claims.map((claim) => claim.id)).toEqual(['s2:c1']);
    expect(brief.terms).toHaveLength(MAX_TERMS);
    expect(brief.terms[0]).toEqual({ term: 'Sparse Routing', definition: 'First definition.' });
    expect(brief.openQuestions).toHaveLength(MAX_OPEN_QUESTIONS);
    expect(brief.openQuestions[0]).toBe('What happens at larger scale?');
    expect(brief.tldr).toBe(
      'The paper routes tokens sparsely and keeps accuracy across model sizes.',
    );
    expect(brief.overview).toEqual({
      contribution: 'A sparse routing policy for large models.',
      researchQuestion: 'Can sparse routing cut compute without losing accuracy?',
      studyType: 'system',
      dataAndSetting: null,
    });
    expect(brief.tags).toEqual(['empirical', 'Routing']);
    expect(result.value.usage).toEqual({ inputTokens: 60, outputTokens: 30 });
    expect(result.value.attempts).toBe(3);

    expect(briefSchema.safeParse(brief).success).toBe(true);

    const sentencesBySection = new Map([
      ['s1', splitSentences(ONE)],
      ['s2', splitSentences(TWO)],
    ]);
    for (const section of brief.sections) {
      const sentences = sentencesBySection.get(section.sectionId) ?? [];
      for (const claim of section.claims) {
        for (const quote of claim.quotes) {
          expect(sentences).toContain(quote.text);
        }
      }
    }
  });

  it('skips a section that fails twice and keeps the other section', async () => {
    const { provider, requests } = scriptedProvider([
      completion('not json at all', 100, 10),
      completion('still not json', 90, 9),
      completion(
        sectionAnswer({
          sectionId: 's2',
          summary: 'Results hold across model sizes.',
          claims: [{ id: 'c1', text: 'Gains hold.', kind: 'claim', cites: [1] }],
          tldr: 'The surviving section tldr.',
        }),
        20,
        5,
      ),
      completion('{"tldr":"A paper summary from the synthesis call."}', 30, 15),
    ]);

    const result = await generateLocalBrief(provider, {
      source,
      sections,
      model: 'mock-model',
    });

    expect(result.ok).toBe(true);
    expect(requests).toHaveLength(4);
    if (!result.ok) return;

    expect(result.value.brief.sections.map((section) => section.sectionId)).toEqual(['s2']);
    expect(result.value.brief.sections[0]?.claims.map((claim) => claim.id)).toEqual(['s2:c1']);
    expect(result.value.usage).toEqual({ inputTokens: 240, outputTokens: 39 });
    expect(result.value.attempts).toBe(4);
  });

  it('returns E_LLM_SCHEMA with issues, usage and attempts when every section fails', async () => {
    const { provider, requests } = scriptedProvider([
      completion('not json', 10, 1),
      completion('still not json', 20, 2),
      completion('not json either', 30, 3),
      completion('also not json', 40, 4),
    ]);

    const result = await generateLocalBrief(provider, {
      source,
      sections,
      model: 'mock-model',
    });

    expect(result.ok).toBe(false);
    expect(requests).toHaveLength(4);
    expect(requests.every((request) => request.system === LOCAL_BRIEF_SYSTEM_PROMPT)).toBe(true);
    if (result.ok) return;

    expect(result.error.code).toBe('E_LLM_SCHEMA');
    expect(result.error.message).toContain('did not return a usable section');
    expect(result.error.issues.length).toBeGreaterThan(0);
    expect(result.error.usage).toEqual({ inputTokens: 100, outputTokens: 10 });
    expect(result.error.attempts).toBe(4);
  });

  it('falls back to the first per-section tldr when the synthesis call returns malformed JSON', async () => {
    const { provider } = scriptedProvider([
      completion(
        sectionAnswer({
          sectionId: 's1',
          summary: 'The method routes tokens sparsely.',
          claims: [{ id: 'c1', text: 'Routing is sparse.', kind: 'method', cites: [1] }],
          tldr: 'The per-section tldr survives.',
        }),
        10,
        5,
      ),
      completion('not json at all', 30, 15),
    ]);

    const result = await generateLocalBrief(provider, {
      source,
      sections: [sections[0]!],
      model: 'mock-model',
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.brief.tldr).toBe('The per-section tldr survives.');
    expect(result.value.brief.overview).toBeUndefined();
    expect(result.value.brief.tags).toBeUndefined();
    expect(result.value.usage).toEqual({ inputTokens: 40, outputTokens: 20 });
    expect(result.value.attempts).toBe(2);
    expect(briefSchema.safeParse(result.value.brief).success).toBe(true);
  });

  it('drops tags the title, abstract and section text do not contain', async () => {
    const { provider, requests } = scriptedProvider([
      completion(
        sectionAnswer({
          sectionId: 's1',
          summary: 'The method routes tokens sparsely.',
          claims: [{ id: 'c1', text: 'Routing is sparse.', kind: 'method', cites: [1] }],
        }),
        10,
        5,
      ),
      completion(
        JSON.stringify({
          tldr: 'The paper routes tokens sparsely.',
          overview: { contribution: 'A sparse routing policy for large models.' },
          tags: ['empirical', 'quantum computing'],
        }),
        30,
        15,
      ),
    ]);

    const result = await generateLocalBrief(provider, {
      source,
      sections: [sections[0]!],
      model: 'mock-model',
    });

    expect(result.ok).toBe(true);
    // The tag rule fails the merge once; the retry drops tags without another
    // provider call, so the brief survives with its overview intact.
    expect(requests).toHaveLength(2);
    if (!result.ok) return;
    expect(result.value.brief.tags).toBeUndefined();
    expect(result.value.brief.overview?.contribution).toBe(
      'A sparse routing policy for large models.',
    );
    expect(result.value.brief.tldr).toBe('The paper routes tokens sparsely.');
    expect(briefSchema.safeParse(result.value.brief).success).toBe(true);
  });

  it('keeps a metric and value copied from the cited sentence', async () => {
    const text = 'Our router improves accuracy by 3.2 points compared to the dense baseline.';
    const metricSections = [{ id: 's1', charStart: 0, charEnd: text.length, text }];
    const { provider } = scriptedProvider([
      completion(
        sectionAnswer({
          sectionId: 's1',
          summary: 'The router beats the dense baseline.',
          claims: [
            {
              id: 'c1',
              text: 'Accuracy improves by 3.2 points.',
              kind: 'result',
              metric: 'accuracy',
              value: '3.2 points',
              comparison: 'vs. the dense baseline',
              cites: [1],
            },
          ],
        }),
        10,
        5,
      ),
      completion('{"tldr":"The router improves accuracy."}', 30, 15),
    ]);

    const result = await generateLocalBrief(provider, {
      source,
      sections: metricSections,
      model: 'mock-model',
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.brief.sections[0]?.claims[0]).toMatchObject({
      metric: 'accuracy',
      value: '3.2 points',
      comparison: 'vs. the dense baseline',
    });
    expect(result.value.attempts).toBe(2);
  });

  it('keeps a section but drops a copied value that is not in the cited sentence', async () => {
    const text = 'Our router improves accuracy by 3.2 points compared to the dense baseline.';
    const metricSections = [{ id: 's1', charStart: 0, charEnd: text.length, text }, sections[1]!];
    const badNumber = sectionAnswer({
      sectionId: 's1',
      summary: 'The router beats the dense baseline.',
      claims: [
        {
          id: 'c1',
          text: 'Accuracy improves by 9.9 points.',
          kind: 'result',
          metric: 'accuracy',
          value: '9.9 points',
          cites: [1],
        },
      ],
    });
    const { provider, requests } = scriptedProvider([
      completion(badNumber, 10, 5),
      completion(
        sectionAnswer({
          sectionId: 's2',
          summary: 'Results hold across model sizes.',
          claims: [{ id: 'c1', text: 'Gains hold.', kind: 'claim', cites: [1] }],
        }),
        30,
        7,
      ),
      completion('{"tldr":"A paper summary."}', 40, 8),
    ]);

    const result = await generateLocalBrief(provider, {
      source,
      sections: metricSections,
      model: 'mock-model',
    });

    // The unquoted number costs the metric and value, not the section: the
    // salvage pass is accepted at once, so the run needs no retry call.
    expect(result.ok).toBe(true);
    expect(requests).toHaveLength(3);
    expect(requests[1]?.user).toContain('## id: s2');
    expect(requests[1]?.user).not.toContain('E_BRIEF_NUMBER');
    if (!result.ok) return;
    expect(result.value.brief.sections.map((section) => section.sectionId)).toEqual(['s1', 's2']);
    const kept = result.value.brief.sections[0]?.claims[0];
    expect(kept?.metric).toBeUndefined();
    expect(kept?.value).toBeUndefined();
    expect(kept?.quotes[0]?.text).toBe(text);
    expect(result.value.brief.warnings).toContain(
      '2 invalid tag, term, question or metric items were dropped.',
    );
    expect(result.value.attempts).toBe(3);
    expect(briefSchema.safeParse(result.value.brief).success).toBe(true);
  });

  it('truncates an over-long tldr to sixty words and keeps the brief valid', async () => {
    const longTldr = Array.from({ length: 70 }, (_, index) => `w${index + 1}`).join(' ');
    const { provider } = scriptedProvider([
      completion(
        sectionAnswer({
          sectionId: 's1',
          summary: 'The method routes tokens sparsely.',
          claims: [{ id: 'c1', text: 'Routing is sparse.', kind: 'method', cites: [1] }],
        }),
        10,
        5,
      ),
      completion(JSON.stringify({ tldr: longTldr }), 30, 15),
    ]);

    const result = await generateLocalBrief(provider, {
      source,
      sections: [sections[0]!],
      model: 'mock-model',
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.brief.tldr.endsWith('w60')).toBe(true);
    expect(result.value.brief.tldr).not.toContain('w61');
    expect(wordCount(result.value.brief.tldr)).toBeLessThanOrEqual(TLDR_MAX_WORDS);
    expect(briefSchema.safeParse(result.value.brief).success).toBe(true);
  });

  it('leaves a references section out of the prompts', async () => {
    const { provider, requests } = scriptedProvider([
      completion(
        sectionAnswer({
          sectionId: 's1',
          summary: 'The method routes tokens sparsely.',
          claims: [{ id: 'c1', text: 'Routing is sparse.', kind: 'method', cites: [1] }],
        }),
        10,
        5,
      ),
      completion(
        sectionAnswer({
          sectionId: 's3',
          summary: 'Results hold across model sizes.',
          claims: [{ id: 'c1', text: 'Gains hold.', kind: 'claim', cites: [1] }],
        }),
        20,
        10,
      ),
      completion(JSON.stringify({ tldr: 'The paper routes tokens sparsely.' }), 30, 15),
    ]);

    const result = await generateLocalBrief(provider, {
      source,
      sections: [
        { ...sections[0]!, role: 'introduction' },
        { ...sections[1]!, kind: 'references', role: 'back-matter' },
        { id: 's3', charStart: 0, charEnd: ONE.length, text: ONE, role: 'method' },
      ],
      model: 'mock-model',
    });

    expect(result.ok).toBe(true);
    expect(requests).toHaveLength(3);
    expect(requests.map((request) => request.user).join('\n')).not.toContain('## id: s2');
    expect(requests[1]?.user).toContain('## id: s3');
    if (!result.ok) return;
    expect(result.value.brief.sections.map((section) => section.sectionId)).toEqual(['s1', 's3']);
  });

  it('prompts an abstract section alongside the body', async () => {
    const { provider, requests } = scriptedProvider([
      completion(
        sectionAnswer({
          sectionId: 's0',
          summary: 'The paper routes tokens sparsely.',
          claims: [{ id: 'c1', text: 'Routing is sparse.', kind: 'method', cites: [1] }],
        }),
        10,
        5,
      ),
      completion(
        sectionAnswer({
          sectionId: 's1',
          summary: 'Results hold across model sizes.',
          claims: [{ id: 'c1', text: 'Gains hold.', kind: 'claim', cites: [1] }],
        }),
        20,
        10,
      ),
      completion(JSON.stringify({ tldr: 'The paper routes tokens sparsely.' }), 30, 15),
    ]);

    const result = await generateLocalBrief(provider, {
      source,
      sections: [
        {
          id: 's0',
          charStart: 0,
          charEnd: ONE.length,
          text: ONE,
          kind: 'abstract',
          role: 'abstract',
        },
        { ...sections[0]!, role: 'results' },
      ],
      model: 'mock-model',
    });

    expect(result.ok).toBe(true);
    expect(requests).toHaveLength(3);
    expect(requests[0]?.user).toContain('## id: s0');
    if (!result.ok) return;
    expect(result.value.brief.sections.map((section) => section.sectionId)).toEqual(['s0', 's1']);
  });

  it('keeps a references section when dropping it would leave less than 40% of the text', async () => {
    const referenceText = `${ONE} ${'More references follow. '.repeat(10)}`;
    const { provider, requests } = scriptedProvider([
      completion(
        sectionAnswer({
          sectionId: 's1',
          summary: 'The method routes tokens sparsely.',
          claims: [{ id: 'c1', text: 'Routing is sparse.', kind: 'method', cites: [1] }],
        }),
        10,
        5,
      ),
      completion(
        sectionAnswer({
          sectionId: 's2',
          summary: 'The references list the prior work.',
          claims: [{ id: 'c1', text: 'Prior work exists.', kind: 'claim', cites: [1] }],
        }),
        20,
        10,
      ),
      completion(JSON.stringify({ tldr: 'The paper routes tokens sparsely.' }), 30, 15),
    ]);

    const result = await generateLocalBrief(provider, {
      source,
      sections: [
        { ...sections[0]!, role: 'introduction' },
        {
          id: 's2',
          charStart: 0,
          charEnd: referenceText.length,
          text: referenceText,
          kind: 'references',
          role: 'back-matter',
        },
      ],
      model: 'mock-model',
    });

    expect(result.ok).toBe(true);
    expect(requests).toHaveLength(3);
    if (!result.ok) return;
    expect(result.value.brief.sections.map((section) => section.sectionId)).toEqual(['s1', 's2']);
  });
});
