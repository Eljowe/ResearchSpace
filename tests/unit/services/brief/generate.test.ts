import { describe, expect, it } from 'vitest';
import { createMemoryRepository } from '../../../../src/db/memory';
import type { Brief, CompletionRequest, LlmProvider } from '../../../../src/services/llm/provider';
import { createMockProvider } from '../../../../src/services/llm/mock';
import { LlmProviderError } from '../../../../src/services/llm/errors';
import {
  briefContentHash,
  briefPaperFingerprint,
  briefPromptSectionFor,
  buildPromptSections,
  generateGroundedBrief,
  regenerateBriefSection,
  type GroundedBriefReady,
} from '../../../../src/services/brief/generate';
import type { BriefPromptSection } from '../../../../src/services/llm/prompts';
import type { SectionKind, SectionNode, SectionRole } from '../../../../src/lib/text/sections';
import { validBrief } from '../../brief/fixtures';
import { buildDoc } from '../../anchor/helpers';

const FIRST = 'We use sparse routing with a top two policy.';
const SECOND = 'Sparse routing reduces the compute needed per token.';
const THIRD = 'Gains hold across all three model sizes studied.';
const DOC_TEXT = [FIRST, SECOND, THIRD].join(' ');

const DOC_INDEX = buildDoc([FIRST, SECOND, THIRD], { perPage: 3 });

const FIRST_END = FIRST.length + 1 + SECOND.length;
const SECOND_START = FIRST_END + 1;

const SECTIONS: BriefPromptSection[] = [
  { id: 's1', charStart: 0, charEnd: FIRST_END, text: DOC_TEXT.slice(0, FIRST_END) },
  {
    id: 's2',
    charStart: SECOND_START,
    charEnd: DOC_TEXT.length,
    text: DOC_TEXT.slice(SECOND_START),
  },
];

const ABSTRACT_TEXT = 'Sparse routing reduces the compute needed per token on three model sizes.';

const ABSTRACT_SECTION: BriefPromptSection = {
  id: 's0',
  kind: 'abstract',
  charStart: 0,
  charEnd: ABSTRACT_TEXT.length,
  text: ABSTRACT_TEXT,
};

/** The same sections, plus the detected Abstract section a real PDF supplies. */
const SECTIONS_WITH_ABSTRACT: BriefPromptSection[] = [ABSTRACT_SECTION, ...SECTIONS];

/** A local-profile answer for one section: each claim cites a sentence number. */
function localSectionAnswer(sectionId: string, tldr: string): string {
  return JSON.stringify({
    tldr,
    sections: [
      {
        sectionId,
        summary: `Summary for ${sectionId}.`,
        claims: [{ id: 'c1', text: 'A grounded claim.', kind: 'method', cites: [1] }],
      },
    ],
    terms: [],
    openQuestions: [],
  });
}

interface CountingProvider {
  provider: LlmProvider;
  calls: () => number;
}

/** The fixture brief always validates; the wrapper only counts provider calls. */
function countingProvider(brief: Brief = validBrief()): CountingProvider {
  const mock = createMockProvider({ brief });
  let calls = 0;

  return {
    provider: {
      id: 'mock',
      label: mock.label,
      summarise: (request) => mock.summarise(request),
      chat: (request) => mock.chat(request),
      complete: (request) => {
        calls += 1;
        return mock.complete(request);
      },
    },
    calls: () => calls,
  };
}

function requireReady(
  result: Awaited<ReturnType<typeof generateGroundedBrief>>,
): GroundedBriefReady {
  if (result.status !== 'ready') {
    throw new Error(`brief failed: ${result.error.code} ${result.error.message}`);
  }
  return result;
}

interface CapturingProvider {
  provider: LlmProvider;
  /** User turns the pipeline sent, in call order. */
  prompts: () => string[];
}

/** Section ids a rendered prompt asks about, from its `## id: <id>` headings. */
function sectionIdsInPrompt(prompt: string): string[] {
  return [...prompt.matchAll(/^## id: (\S+)[ \t]*$/gm)].flatMap((match) =>
    match[1] === undefined ? [] : [match[1]],
  );
}

/** The fixture brief limited to the sections this prompt asks about. */
function fixtureForPrompt(prompt: string): Brief {
  const fixture = validBrief();
  const asked = new Set(sectionIdsInPrompt(prompt));
  return {
    ...fixture,
    sections: fixture.sections.filter((section) => asked.has(section.sectionId)),
  };
}

/** The fixture brief, with every user turn recorded for inspection. */
function capturingProvider(): CapturingProvider {
  const mock = createMockProvider({ brief: validBrief() });
  const prompts: string[] = [];

  return {
    provider: {
      id: 'mock',
      label: mock.label,
      summarise: (request) => mock.summarise(request),
      chat: (request) => mock.chat(request),
      complete: (request) => {
        prompts.push(request.user);
        // A real provider answers for the section it was asked about; the
        // two-section fixture must not answer a one-section regeneration with
        // an unknown section id.
        const fixture = createMockProvider({ brief: fixtureForPrompt(request.user) });
        return fixture.complete(request);
      },
    },
    prompts: () => prompts,
  };
}

/** One `Title:` or `Abstract:` line from a rendered prompt. */
function promptLine(prompt: string | undefined, label: 'Title' | 'Abstract'): string | undefined {
  return prompt?.split('\n').find((line) => line.startsWith(`${label}: `));
}

function freshInput() {
  const repository = createMemoryRepository();
  const counter = countingProvider();
  return {
    counter,
    base: {
      sourceId: 'src-cache-test',
      docIndex: DOC_INDEX,
      sections: SECTIONS,
      provider: counter.provider,
      source: { title: 'Routing at Scale' },
      model: 'mock-model',
      repository,
    } as const,
  };
}

/** The user report: 28 sections, four- to five-word quotes in the last two. */
const USER_TEXTS = Array.from({ length: 28 }, (_, index) => {
  const number = index + 1;
  if (number === 26) {
    return 'Section 26 uses sparse routing with a top two policy on every token.';
  }
  if (number === 27) {
    return 'Section 27 reports that routing improves accuracy by three points on average.';
  }
  return `Section ${number} describes the method and the evaluation protocol in detail.`;
});

const USER_SECTIONS: BriefPromptSection[] = (() => {
  let cursor = 0;
  return USER_TEXTS.map((text, index) => {
    const section = {
      id: `s${index + 1}`,
      charStart: cursor,
      charEnd: cursor + text.length,
      text,
    };
    cursor += text.length + 1;
    return section;
  });
})();

const USER_INDEX = buildDoc(USER_TEXTS);

function userCaseBrief(): Brief {
  return {
    tldr: 'Sparse routing cuts compute while keeping accuracy across model sizes.',
    sections: USER_TEXTS.map((text, index) => {
      const number = index + 1;
      const quote =
        number === 26
          ? 'with a top two policy'
          : number === 27
            ? 'routing improves accuracy by three'
            : text;
      return {
        sectionId: `s${number}`,
        summary: 'The section describes the routing method.',
        claims: [
          { id: `c${number}`, text: 'A method claim.', kind: 'method', quotes: [{ text: quote }] },
        ],
      };
    }),
    terms: [],
    openQuestions: [],
    truncation: [],
  };
}

describe('briefContentHash', () => {
  it('changes when only the abstract changes', async () => {
    const base = await briefContentHash(DOC_TEXT, SECTIONS, null);
    const repeat = await briefContentHash(DOC_TEXT, SECTIONS, null);
    const withAbstract = await briefContentHash(DOC_TEXT, SECTIONS, 'We study sparse routing.');
    const otherAbstract = await briefContentHash(DOC_TEXT, SECTIONS, 'We study dense routing.');

    expect(repeat).toBe(base);
    expect(withAbstract).not.toBe(base);
    expect(otherAbstract).not.toBe(withAbstract);
  });

  it('misses the cache when only the abstract changes', async () => {
    const { base, counter } = freshInput();
    const source = { title: 'Routing at Scale' };

    const first = requireReady(
      await generateGroundedBrief({ ...base, source: { ...source, abstract: 'First abstract.' } }),
    );
    expect(first.cached).toBe(false);

    const second = requireReady(
      await generateGroundedBrief({ ...base, source: { ...source, abstract: 'Second abstract.' } }),
    );

    expect(second.cached).toBe(false);
    expect(second.contentHash).not.toBe(first.contentHash);
    expect(counter.calls()).toBe(2);
  });

  it('restores an abstract-bearing row without the provider when the reader has the abstract', async () => {
    const { base, counter } = freshInput();
    const source = {
      title: 'Routing at Scale',
      abstract: 'We study sparse routing across three model sizes.',
    };

    const first = requireReady(await generateGroundedBrief({ ...base, source }));
    expect(first.cached).toBe(false);
    expect(first.contentHash).toBe(
      await briefContentHash(DOC_INDEX.norm, SECTIONS, source.abstract),
    );

    const restored = requireReady(await generateGroundedBrief({ ...base, source }));

    expect(restored.cached).toBe(true);
    expect(restored.contentHash).toBe(first.contentHash);
    expect(counter.calls()).toBe(1);
    // A call site that cannot see the abstract computes a different key, so it
    // must never pass null and then claim the row is missing on purpose.
    expect(await briefContentHash(DOC_INDEX.norm, SECTIONS, null)).not.toBe(first.contentHash);
  });
});

describe('generateGroundedBrief cache identity', () => {
  it('returns the stored row without the provider when the key matches', async () => {
    const { base, counter } = freshInput();

    const first = requireReady(await generateGroundedBrief(base));
    expect(first.cached).toBe(false);
    expect(counter.calls()).toBe(1);

    const cached = requireReady(await generateGroundedBrief(base));
    expect(cached.cached).toBe(true);
    expect(counter.calls()).toBe(1);
  });

  it('reaches the provider on the same key when force is true', async () => {
    const { base, counter } = freshInput();

    requireReady(await generateGroundedBrief(base));
    expect(counter.calls()).toBe(1);

    const forced = requireReady(await generateGroundedBrief({ ...base, force: true }));

    expect(forced.cached).toBe(false);
    expect(forced.attempts).toBeGreaterThanOrEqual(1);
    expect(counter.calls()).toBe(2);
  });

  it('misses the cache for a different model', async () => {
    const { base, counter } = freshInput();

    requireReady(await generateGroundedBrief(base));
    expect(counter.calls()).toBe(1);

    const other = requireReady(await generateGroundedBrief({ ...base, model: 'another-model' }));

    expect(other.cached).toBe(false);
    expect(other.model).toBe('another-model');
    expect(counter.calls()).toBe(2);
  });

  it('reports the first attempt usage when the retry call throws', async () => {
    // LLM-06: the first attempt was billed even though the retry never answered.
    const { base } = freshInput();
    const mock = createMockProvider({ brief: validBrief() });
    let calls = 0;
    const provider: LlmProvider = {
      id: 'mock',
      label: 'Failing retry provider',
      summarise: (request) => mock.summarise(request),
      chat: (request) => mock.chat(request),
      complete: async () => {
        calls += 1;
        if (calls === 1) {
          return {
            text: 'not json at all',
            usage: { inputTokens: 100, outputTokens: 20 },
            finishReason: 'stop',
          };
        }
        throw new LlmProviderError('E_LLM_UPSTREAM', 'The provider request did not complete.');
      },
    };

    const result = await generateGroundedBrief({ ...base, provider });

    expect(result.status).toBe('failed');
    if (result.status !== 'failed') return;
    expect(calls).toBe(2);
    expect(result.error.code).toBe('E_LLM_UPSTREAM');
    expect(result.usage).toEqual({ inputTokens: 100, outputTokens: 20 });
  });

  it('uses the provider model, never the provider id, when no model is given', async () => {
    // LLM-02: "anthropic" and "openai" are provider ids; sending one as the
    // model fails upstream, so the configured model is the fallback.
    const { base } = freshInput();
    const mock = createMockProvider({ brief: validBrief() });
    const requests: CompletionRequest[] = [];
    const provider: LlmProvider = {
      id: 'anthropic',
      label: 'Anthropic test provider',
      model: 'claude-sonnet-4-6',
      summarise: (request) => mock.summarise(request),
      chat: (request) => mock.chat(request),
      complete: (request) => {
        requests.push(request);
        return mock.complete(request);
      },
    };

    const result = requireReady(
      await generateGroundedBrief({ ...base, provider, model: undefined }),
    );

    expect(requests[0]?.model).toBe('claude-sonnet-4-6');
    expect(result.model).toBe('claude-sonnet-4-6');
  });

  it('stores brief-local@3 and calls the runner once per section plus the synthesis', async () => {
    const { base } = freshInput();
    const mock = createMockProvider({ brief: validBrief() });
    const queue = [
      localSectionAnswer('s1', 'Per-section tldr one.'),
      localSectionAnswer('s2', 'Per-section tldr two.'),
      JSON.stringify({ tldr: 'Sparse routing reduces compute across model sizes.' }),
    ];
    const requests: CompletionRequest[] = [];
    const provider: LlmProvider = {
      id: 'mock',
      label: 'Local test provider',
      promptProfile: 'local',
      summarise: (request) => mock.summarise(request),
      chat: (request) => mock.chat(request),
      complete: async (request) => {
        requests.push(request);
        const next = queue.shift();
        if (next === undefined) throw new Error('provider script exhausted');
        return {
          text: next,
          usage: { inputTokens: 1, outputTokens: 1 },
          finishReason: 'stop',
        };
      },
    };

    const result = await generateGroundedBrief({ ...base, provider });

    const ready = requireReady(result);
    expect(requests).toHaveLength(3);
    expect(ready.promptVersion).toBe('brief-local@3');
    expect(ready.brief.sections.map((section) => section.sectionId)).toEqual(['s1', 's2']);
    expect(ready.brief.sections[0]?.claims[0]?.quotes[0]?.text).toBe(FIRST);
    expect(ready.brief.sections[1]?.claims[0]?.quotes[0]?.text).toBe(THIRD);
  });
});

describe('brief generation mode', () => {
  /** One long-profile section answer: summary plus one method claim. */
  function longSectionAnswer(summary: string, quote: string): string {
    return JSON.stringify({
      summary,
      claims: [
        { text: 'The section describes its approach.', kind: 'method', quotes: [{ text: quote }] },
      ],
    });
  }

  /** The paper-level synthesis answer for the kept section ids. */
  function longSynthesisAnswer(ids: readonly string[]): string {
    return JSON.stringify({
      tldr: 'Sparse routing reduces compute across the model sizes studied.',
      sections: ids.map((sectionId) => ({
        sectionId,
        summary: 'This section covers the routing approach.',
        claims: [],
      })),
      terms: [],
      openQuestions: [],
    });
  }

  function scriptedLongProvider(answers: readonly string[]): {
    provider: LlmProvider;
    requests: CompletionRequest[];
  } {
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
          return { text: next, usage: { inputTokens: 1, outputTokens: 1 }, finishReason: 'stop' };
        },
      },
    };
  }

  const LONG_ANSWERS = [
    longSectionAnswer('The method uses sparse routing.', FIRST),
    longSectionAnswer('Gains hold across sizes.', THIRD),
    longSynthesisAnswer(['s1', 's2']),
  ];

  /**
   * Sections long enough that both 2,000-character floors together exceed the
   * 3,200-character budget a 2,400-token window leaves. The quote sentences stay
   * in their own section so each one resolves.
   */
  const LONG_SECTIONS: BriefPromptSection[] = [FIRST, `${SECOND} ${THIRD}`].map((text, index) => {
    let padded = text;
    while (padded.length < 2_100) {
      padded += ' The section then describes the setup and the evaluation protocol in detail.';
    }
    return { id: `s${index + 1}`, charStart: 0, charEnd: padded.length, text: padded };
  });

  it("routes mode: 'per-section' to the long path", async () => {
    const { base } = freshInput();
    const script = scriptedLongProvider(LONG_ANSWERS);

    const ready = requireReady(
      await generateGroundedBrief({ ...base, provider: script.provider, mode: 'per-section' }),
    );

    expect(script.requests).toHaveLength(3);
    expect(ready.promptVersion).toBe('brief-long@2');
    expect(ready.cached).toBe(false);
    expect(ready.brief.sections.map((section) => section.sectionId)).toEqual(['s1', 's2']);
  });

  it("mode: 'auto' keeps the single call for a fitting document", async () => {
    const { base, counter } = freshInput();

    const ready = requireReady(await generateGroundedBrief({ ...base, mode: 'auto' }));

    expect(counter.calls()).toBe(1);
    expect(ready.promptVersion).toBe('brief@6');
  });

  it('keeps the 28-section user brief with one provider call when two quotes are short', async () => {
    const repository = createMemoryRepository();
    const counter = countingProvider(userCaseBrief());

    const ready = requireReady(
      await generateGroundedBrief({
        sourceId: 'src-salvage-user',
        docIndex: USER_INDEX,
        sections: USER_SECTIONS,
        provider: counter.provider,
        source: { title: 'Routing at Scale' },
        model: 'mock-model',
        repository,
      }),
    );

    // Sections 26 and 27 quoted four or five words; widening them costs no
    // second paid call and loses no section.
    expect(counter.calls()).toBe(1);
    expect(ready.attempts).toBe(1);
    expect(ready.brief.sections).toHaveLength(28);
    expect(ready.brief.sections[25]?.claims[0]?.quotes[0]?.text).toBe(USER_TEXTS[25]);
    expect(ready.brief.sections[26]?.claims[0]?.quotes[0]?.text).toBe(USER_TEXTS[26]);
    expect(ready.brief.warnings).toContain('Section s26: 1 short quote widened.');
    expect(ready.brief.warnings).toContain('Section s27: 1 short quote widened.');
  });

  it("mode: 'auto' falls back to the long path when the single prompt cannot fit", async () => {
    const { base } = freshInput();
    const script = scriptedLongProvider(LONG_ANSWERS);
    // The v6 prompt template alone is over 2,500 tokens, so a 2,800-token
    // window has no single-call allocation once the sections are added: the
    // assembled-prompt preflight fails and `auto` switches to per-section. The
    // synthesis call over the condensed sections still fits.
    const provider: LlmProvider = {
      ...script.provider,
      promptBudget: { contextTokens: 2_800, maxOutputTokens: 100 },
    };

    const ready = requireReady(
      await generateGroundedBrief({
        ...base,
        sections: LONG_SECTIONS,
        provider,
        mode: 'auto',
      }),
    );

    expect(script.requests).toHaveLength(3);
    expect(ready.promptVersion).toBe('brief-long@2');
    expect(ready.brief.sections.map((section) => section.sectionId)).toEqual(['s1', 's2']);
  });

  it('stores a section the long path dropped after two failed attempts', async () => {
    const { base } = freshInput();
    const script = scriptedLongProvider([
      'not json',
      'still not json',
      longSectionAnswer('Gains hold across sizes.', THIRD),
      longSynthesisAnswer(['s2']),
    ]);

    const ready = requireReady(
      await generateGroundedBrief({
        ...base,
        sections: LONG_SECTIONS,
        provider: script.provider,
        mode: 'per-section',
      }),
    );

    // s1 failed twice and is gone from the body; the omission is stored rather
    // than silently lost.
    expect(ready.brief.sections.map((section) => section.sectionId)).toEqual(['s2']);
    expect(ready.brief.skipped).toEqual([{ sectionId: 's1', code: 'E_BRIEF_SCHEMA' }]);
    expect(script.requests).toHaveLength(4);
  });
});

describe('prompt source', () => {
  it('uses the detected abstract section when no abstract is stored', async () => {
    const repository = createMemoryRepository();
    const capture = capturingProvider();

    const result = requireReady(
      await generateGroundedBrief({
        sourceId: 'src-section-abstract',
        docIndex: DOC_INDEX,
        sections: SECTIONS_WITH_ABSTRACT,
        provider: capture.provider,
        source: { title: 'Routing at Scale', abstract: null },
        model: 'mock-model',
        repository,
      }),
    );

    const prompt = capture.prompts()[0];
    expect(promptLine(prompt, 'Abstract')).toBe(`Abstract: ${ABSTRACT_TEXT}`);
    // The section-derived abstract is prompt input and part of the cache key,
    // exactly like a stored one.
    expect(result.contentHash).toBe(
      await briefContentHash(DOC_INDEX.norm, SECTIONS_WITH_ABSTRACT, ABSTRACT_TEXT),
    );
  });

  it('prefers a stored abstract over the detected section', async () => {
    const repository = createMemoryRepository();
    const capture = capturingProvider();
    const stored = 'The stored summary names routing as the contribution.';

    const result = requireReady(
      await generateGroundedBrief({
        sourceId: 'src-stored-abstract',
        docIndex: DOC_INDEX,
        sections: SECTIONS_WITH_ABSTRACT,
        provider: capture.provider,
        source: { title: 'Routing at Scale', abstract: stored },
        model: 'mock-model',
        repository,
      }),
    );

    expect(promptLine(capture.prompts()[0], 'Abstract')).toBe(`Abstract: ${stored}`);
    expect(result.contentHash).toBe(
      await briefContentHash(DOC_INDEX.norm, SECTIONS_WITH_ABSTRACT, stored),
    );
    expect(result.contentHash).not.toBe(
      await briefContentHash(DOC_INDEX.norm, SECTIONS_WITH_ABSTRACT, ABSTRACT_TEXT),
    );
  });

  it('renders Unknown when neither a stored nor a detected abstract exists', async () => {
    const repository = createMemoryRepository();
    const capture = capturingProvider();

    requireReady(
      await generateGroundedBrief({
        sourceId: 'src-no-abstract',
        docIndex: DOC_INDEX,
        sections: SECTIONS,
        provider: capture.provider,
        source: { title: 'Routing at Scale', abstract: null },
        model: 'mock-model',
        repository,
      }),
    );

    expect(promptLine(capture.prompts()[0], 'Abstract')).toBe('Abstract: Unknown');
  });

  it('regenerates a section with the same title and abstract as the first run', async () => {
    const repository = createMemoryRepository();
    const capture = capturingProvider();
    const source = { title: 'Routing at Scale', abstract: null };
    const section = SECTIONS_WITH_ABSTRACT.find((candidate) => candidate.id === 's2');
    if (section === undefined) throw new Error('the s2 fixture is missing');

    const first = requireReady(
      await generateGroundedBrief({
        sourceId: 'src-regenerate-prompt',
        docIndex: DOC_INDEX,
        sections: SECTIONS_WITH_ABSTRACT,
        provider: capture.provider,
        source,
        model: 'mock-model',
        repository,
        force: true,
      }),
    );

    const regenerated = requireReady(
      await regenerateBriefSection({
        existing: first,
        section,
        sections: SECTIONS_WITH_ABSTRACT,
        docIndex: DOC_INDEX,
        provider: capture.provider,
        sourceId: 'src-regenerate-prompt',
        source,
        repository,
      }),
    );

    expect(regenerated.contentHash).toBe(first.contentHash);
    const [initialPrompt, regeneratedPrompt] = capture.prompts();
    expect(promptLine(initialPrompt, 'Abstract')).toBe(`Abstract: ${ABSTRACT_TEXT}`);
    expect(promptLine(regeneratedPrompt, 'Abstract')).toBe(promptLine(initialPrompt, 'Abstract'));
    expect(promptLine(regeneratedPrompt, 'Title')).toBe(promptLine(initialPrompt, 'Title'));
    expect(promptLine(regeneratedPrompt, 'Title')).toBe('Title: Routing at Scale');
  });
});

describe('buildPromptSections', () => {
  interface Entry {
    id: string;
    kind: SectionKind;
    role: SectionRole;
    text: string;
  }

  /** Top-level sections in order, text separated by one space like a real document. */
  function build(entries: readonly Entry[]): { docText: string; sections: SectionNode[] } {
    let cursor = 0;
    const sections = entries.map((entry) => {
      const section: SectionNode = {
        id: entry.id,
        kind: entry.kind,
        role: entry.role,
        level: 1,
        title: entry.id,
        charStart: cursor,
        charEnd: cursor + entry.text.length,
        pageStart: 1,
        pageEnd: 1,
        parent: null,
      };
      cursor = section.charEnd + 1;
      return section;
    });
    return { docText: entries.map((entry) => entry.text).join(' '), sections };
  }

  it('leaves references and annexes out and keeps the front matter and abstract', () => {
    const { docText, sections } = build([
      { id: 'front', kind: 'heading', role: 'body', text: 'Front matter.' },
      { id: 'abstract', kind: 'abstract', role: 'abstract', text: 'The abstract.' },
      { id: 'intro', kind: 'heading', role: 'introduction', text: 'The introduction.' },
      { id: 'method', kind: 'heading', role: 'method', text: 'The method.' },
      { id: 'refs', kind: 'references', role: 'back-matter', text: 'References list.' },
      { id: 'annex', kind: 'annex', role: 'back-matter', text: 'Appendix material.' },
    ]);

    const prompt = buildPromptSections(docText, sections);

    expect(prompt.map((section) => section.id)).toEqual(['front', 'abstract', 'intro', 'method']);
    expect(prompt.map((section) => section.role)).toEqual([
      'body',
      'abstract',
      'introduction',
      'method',
    ]);
    expect(prompt.map((section) => section.text)).toEqual([
      'Front matter.',
      'The abstract.',
      'The introduction.',
      'The method.',
    ]);
  });

  it('keeps every section when back matter would drop more than 60% of the text', () => {
    const { docText, sections } = build([
      { id: 'body', kind: 'heading', role: 'introduction', text: 'Body.' },
      { id: 'refs', kind: 'references', role: 'back-matter', text: 'R'.repeat(20) },
    ]);

    expect(buildPromptSections(docText, sections).map((section) => section.id)).toEqual([
      'body',
      'refs',
    ]);
  });

  it('carries the detected role into a single prompt section', () => {
    const { docText, sections } = build([
      { id: 'intro', kind: 'heading', role: 'introduction', text: 'The introduction.' },
    ]);
    const section = sections[0];
    if (section === undefined) throw new Error('the section fixture is missing');

    expect(briefPromptSectionFor(docText, section)).toEqual({
      id: 'intro',
      kind: 'heading',
      role: 'introduction',
      charStart: section.charStart,
      charEnd: section.charEnd,
      text: 'The introduction.',
    });
  });
});

describe('briefPaperFingerprint', () => {
  it('is stable for the same details and changes with the title', async () => {
    const details = { title: 'Routing at Scale', authors: ['Ada Author'], year: 2024 };

    const first = await briefPaperFingerprint(details);
    expect(await briefPaperFingerprint(details)).toBe(first);

    const retitled = await briefPaperFingerprint({
      ...details,
      title: 'Routing at Scale, Revised',
    });
    expect(retitled).not.toBe(first);
  });
});

describe('generateGroundedBrief paper fingerprint', () => {
  it('keeps the stored fingerprint on a non-forced cache hit after a metadata change', async () => {
    const { base, counter } = freshInput();

    const first = requireReady(
      await generateGroundedBrief({ ...base, source: { title: 'Routing at Scale' } }),
    );
    expect(first.brief.paperFingerprint).toBe(
      await briefPaperFingerprint({ title: 'Routing at Scale' }),
    );

    // The title is prompt input but not part of `contentHash`, so the same key
    // still hits: the row keeps the details it was written from.
    const cached = requireReady(
      await generateGroundedBrief({ ...base, source: { title: 'Routing at Scale, Revised' } }),
    );

    expect(cached.cached).toBe(true);
    expect(counter.calls()).toBe(1);
    expect(cached.brief.paperFingerprint).toBe(first.brief.paperFingerprint);
  });

  it('stores the new fingerprint on a forced rerun', async () => {
    const { base, counter } = freshInput();
    const first = requireReady(await generateGroundedBrief({ ...base }));
    const revisedSource = { title: 'Routing at Scale, Revised' };

    const forced = requireReady(
      await generateGroundedBrief({ ...base, source: revisedSource, force: true }),
    );

    expect(forced.cached).toBe(false);
    expect(counter.calls()).toBe(2);
    expect(forced.brief.paperFingerprint).not.toBe(first.brief.paperFingerprint);
    expect(forced.brief.paperFingerprint).toBe(await briefPaperFingerprint(revisedSource));
  });
});

describe('regenerateBriefSection paper fingerprint', () => {
  const SECTION = SECTIONS_WITH_ABSTRACT.find((candidate) => candidate.id === 's2');
  if (SECTION === undefined) throw new Error('the s2 fixture is missing');

  it('keeps the stored fingerprint when regenerated from newer details', async () => {
    const repository = createMemoryRepository();
    const capture = capturingProvider();
    const first = requireReady(
      await generateGroundedBrief({
        sourceId: 'src-regenerate-fingerprint',
        docIndex: DOC_INDEX,
        sections: SECTIONS_WITH_ABSTRACT,
        provider: capture.provider,
        source: { title: 'Routing at Scale', abstract: null },
        model: 'mock-model',
        repository,
      }),
    );

    const regenerated = requireReady(
      await regenerateBriefSection({
        existing: first,
        section: SECTION,
        sections: SECTIONS_WITH_ABSTRACT,
        docIndex: DOC_INDEX,
        provider: capture.provider,
        sourceId: 'src-regenerate-fingerprint',
        source: { title: 'Routing at Scale, Revised', abstract: null },
        repository,
      }),
    );

    // One section's answer cannot speak for the paper-level details, so the
    // stored fingerprint survives a regeneration that saw newer metadata.
    expect(regenerated.brief.paperFingerprint).toBe(first.brief.paperFingerprint);
    expect(regenerated.brief.paperFingerprint).not.toBe(
      await briefPaperFingerprint({ title: 'Routing at Scale, Revised' }),
    );
  });

  it('leaves a legacy brief without a fingerprint without one', async () => {
    const repository = createMemoryRepository();
    const capture = capturingProvider();
    const first = requireReady(
      await generateGroundedBrief({
        sourceId: 'src-regenerate-legacy',
        docIndex: DOC_INDEX,
        sections: SECTIONS_WITH_ABSTRACT,
        provider: capture.provider,
        source: { title: 'Routing at Scale', abstract: null },
        model: 'mock-model',
        repository,
      }),
    );
    const legacyBrief: Brief = { ...first.brief };
    delete legacyBrief.paperFingerprint;

    const regenerated = requireReady(
      await regenerateBriefSection({
        existing: { ...first, brief: legacyBrief },
        section: SECTION,
        sections: SECTIONS_WITH_ABSTRACT,
        docIndex: DOC_INDEX,
        provider: capture.provider,
        sourceId: 'src-regenerate-legacy',
        source: { title: 'Routing at Scale', abstract: null },
        repository,
      }),
    );

    expect(regenerated.brief.paperFingerprint).toBeUndefined();
  });
});
