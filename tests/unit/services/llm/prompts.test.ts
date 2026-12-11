import { describe, expect, it } from 'vitest';
import promptSource from '../../../../prompts/brief.v7.md?raw';
import {
  ABSTRACT_MAX_CHARS,
  ABSTRACT_TRUNCATION_MARKER,
  LOCAL_PROMPT_VERSION,
  LONG_PROMPT_VERSION,
  PROMPT_VERSION,
  SECTION_CHAR_BUDGET,
  TRUNCATION_MARKER,
  buildBriefPrompt,
  buildLocalSynthesisPrompt,
  buildLongSectionPrompt,
  promptVersionForProfile,
} from '../../../../src/services/llm/prompts';

const source = {
  title: 'Routing at Scale',
  authors: ['Ada Lovelace', 'Grace Hopper'],
  year: 2024,
};

const sections = [
  { id: 's1', charStart: 0, charEnd: 120, text: 'We introduce a routing policy.' },
  { id: 's2', charStart: 120, charEnd: 400, text: 'Results improve on all baselines.' },
];

describe('buildBriefPrompt', () => {
  it('uses brief@7 and leaves no placeholder behind', () => {
    expect(PROMPT_VERSION).toBe('brief@7');
    const { prompt, promptVersion } = buildBriefPrompt({ source, sections });

    expect(promptVersion).toBe('brief@7');
    expect(prompt).toContain('6 to 60 words');
    expect(prompt).toContain('6 to 500 characters');
    expect(prompt).not.toContain('6 to 35 words');
    expect(prompt).toContain('must carry a `claims` array');
    expect(prompt).toContain('## Worked example');
    expect(prompt).toContain('Never copy any text, numbers, terms, or tags from this example');
    expect(prompt).not.toContain('{{');
  });

  it('interpolates title, authors, and year', () => {
    const { prompt } = buildBriefPrompt({ source, sections });

    expect(prompt).toContain('Title: Routing at Scale');
    expect(prompt).toContain('Authors: Ada Lovelace, Grace Hopper');
    expect(prompt).toContain('Year: 2024');
  });

  it('inserts dollar replacement patterns and placeholders in paper text literally', () => {
    // LLM-01: String.replace treats `$&`, `$$`, `$'` and `$` as replacement
    // syntax, and a second pass re-expands a value that contains a placeholder.
    const text = "Costs $5 and $$6; keep $&, $` and $' as text, plus {{SECTIONS}}.";
    const { prompt } = buildBriefPrompt({
      source: { ...source, title: "Cost $' analysis" },
      sections: [{ id: 's1', charStart: 0, charEnd: text.length, text }],
    });

    expect(prompt).toContain("Title: Cost $' analysis");
    expect(prompt).toContain(text);
    expect(prompt.split(text)).toHaveLength(2);
    expect(prompt).toContain('Abstract: Unknown');
  });

  it('falls back to Unknown for missing metadata', () => {
    const { prompt } = buildBriefPrompt({ source: { title: '  ' }, sections });

    expect(prompt).toContain('Title: Untitled');
    expect(prompt).toContain('Authors: Unknown');
    expect(prompt).toContain('Year: Unknown');
    expect(prompt).toContain('Abstract: Unknown');
  });

  it('interpolates the abstract on one line', () => {
    const { prompt } = buildBriefPrompt({
      source: { ...source, abstract: '  We study routing.\n\nIt cuts compute.  ' },
      sections,
    });

    expect(prompt).toContain('Abstract: We study routing. It cuts compute.');
    expect(prompt).not.toContain('{{');
  });

  it('renders a null abstract as Unknown', () => {
    const { prompt } = buildBriefPrompt({ source: { ...source, abstract: null }, sections });

    expect(prompt).toContain('Abstract: Unknown');
  });

  it('truncates an over-long abstract and marks it', () => {
    const abstract = 'a'.repeat(ABSTRACT_MAX_CHARS + 500);
    const { prompt } = buildBriefPrompt({ source: { ...source, abstract }, sections });

    expect(prompt).toContain(`${'a'.repeat(ABSTRACT_MAX_CHARS)}${ABSTRACT_TRUNCATION_MARKER}`);
    expect(prompt).not.toContain('a'.repeat(ABSTRACT_MAX_CHARS + 1));
    expect(prompt).not.toContain('{{');
  });

  it('renders each section as id, role, char range, then text', () => {
    const { prompt, truncation } = buildBriefPrompt({ source, sections });

    expect(prompt).toContain('## id: s1\nrole: body\n0-120\nWe introduce a routing policy.');
    expect(prompt).toContain('## id: s2\nrole: body\n120-400\nResults improve on all baselines.');
    expect(truncation).toEqual([]);
  });

  it('renders the detected role in the section header', () => {
    const { prompt } = buildBriefPrompt({
      source,
      sections: sections.map((section, index) => ({
        ...section,
        role: index === 0 ? ('introduction' as const) : ('results' as const),
      })),
    });

    expect(prompt).toContain('## id: s1\nrole: introduction\n0-120\n');
    expect(prompt).toContain('## id: s2\nrole: results\n120-400\n');
  });

  it('tells the model results live in results, discussion and conclusion sections', () => {
    const { prompt } = buildBriefPrompt({ source, sections });

    expect(prompt).toContain('Results are expected in the abstract');
    expect(prompt).toContain('`results`, `discussion`, or `conclusion`');
    expect(prompt).toContain('only when');
    expect(prompt).toContain("explicitly reports this work's own outcome");
    expect(prompt).toContain('A digit alone never makes a result');
    expect(prompt).toContain('choose `claim`');
    expect(prompt).toContain('list of attachments, references, or other back matter');
  });

  it('ignores a section kind, which only feeds the abstract fallback', () => {
    const plain = buildBriefPrompt({ source, sections });
    const labelled = buildBriefPrompt({
      source,
      sections: sections.map((section) => ({ ...section, kind: 'abstract' as const })),
    });

    expect(labelled.prompt).toBe(plain.prompt);
    expect(labelled.prompt).not.toContain('abstract as');
  });

  it('states the character budget in the prompt', () => {
    const { prompt } = buildBriefPrompt({ source, sections });

    expect(prompt).toContain(`${SECTION_CHAR_BUDGET} characters`);
    expect(prompt).toContain('[truncated]');
  });

  it('truncates a 20k-character section in the middle and records what was sent', () => {
    const longText = 'a'.repeat(20_000);
    const { prompt, truncation } = buildBriefPrompt({
      source,
      sections: [{ id: 's-long', charStart: 0, charEnd: longText.length, text: longText }],
    });

    expect(truncation).toEqual([
      {
        sectionId: 's-long',
        charsSent: SECTION_CHAR_BUDGET - TRUNCATION_MARKER.length,
        charsTotal: 20_000,
      },
    ]);
    expect(prompt).toContain(TRUNCATION_MARKER.trim());
    expect(prompt).not.toContain(longText);
    expect(prompt).toContain('## id: s-long');
    const sectionStart = prompt.indexOf('## id: s-long');
    const taskStart = prompt.indexOf('## Task');
    expect(taskStart).toBeGreaterThan(sectionStart);
    expect(prompt.slice(sectionStart, taskStart).length).toBeLessThan(SECTION_CHAR_BUDGET + 100);
  });

  it('keeps a section exactly at the budget and truncates one character more', () => {
    const atBudget = buildBriefPrompt({
      source,
      sections: [{ id: 's1', charStart: 0, charEnd: 1, text: 'b'.repeat(SECTION_CHAR_BUDGET) }],
    });
    const overBudget = buildBriefPrompt({
      source,
      sections: [{ id: 's2', charStart: 0, charEnd: 1, text: 'b'.repeat(SECTION_CHAR_BUDGET + 1) }],
    });

    expect(atBudget.truncation).toEqual([]);
    expect(overBudget.truncation).toEqual([
      {
        sectionId: 's2',
        charsSent: SECTION_CHAR_BUDGET - TRUNCATION_MARKER.length,
        charsTotal: SECTION_CHAR_BUDGET + 1,
      },
    ]);
  });

  it('caps sections at 12000 characters when no override is given', () => {
    const longText = 'e'.repeat(5_000);
    const { prompt, truncation } = buildBriefPrompt({
      source,
      sections: [{ id: 's-default', charStart: 0, charEnd: longText.length, text: longText }],
    });

    expect(SECTION_CHAR_BUDGET).toBe(12_000);
    expect(prompt).toContain('Each section is capped at 12000 characters');
    expect(truncation).toEqual([]);
  });

  it('uses an explicit section budget for truncation and the note', () => {
    const longText = 'd'.repeat(5_000);
    const { prompt, truncation } = buildBriefPrompt({
      source,
      sections: [{ id: 's-local', charStart: 0, charEnd: longText.length, text: longText }],
      sectionCharBudget: 2_000,
    });

    expect(prompt).toContain('Each section is capped at 2000 characters');
    expect(prompt).toContain('[truncated]');
    expect(prompt).not.toContain(longText);
    expect(truncation).toEqual([
      { sectionId: 's-local', charsSent: 2_000 - TRUNCATION_MARKER.length, charsTotal: 5_000 },
    ]);
  });

  it('applies a per-section map and the shared note where no single cap exists', () => {
    const longText = 'f'.repeat(5_000);
    const { prompt, truncation } = buildBriefPrompt({
      source,
      sections: [
        { id: 's1', charStart: 0, charEnd: longText.length, text: longText },
        {
          id: 's2',
          charStart: longText.length,
          charEnd: longText.length + 39,
          text: 'Results improve on all baselines.',
        },
      ],
      sectionCharBudgets: new Map([
        ['s1', 2_000],
        ['s2', 8_000],
      ]),
    });

    expect(prompt).toContain('Sections may be shortened to fit');
    expect(prompt).not.toContain('Each section is capped at');
    expect(truncation).toEqual([
      { sectionId: 's1', charsSent: 2_000 - TRUNCATION_MARKER.length, charsTotal: 5_000 },
    ]);
    const firstSection = prompt.slice(prompt.indexOf('## id: s1'), prompt.indexOf('## id: s2'));
    expect(firstSection).toContain('[truncated]');
    expect(firstSection.length).toBeLessThan(2_000 + 100);
    const secondSection = prompt.slice(prompt.indexOf('## id: s2')).split('## Task')[0] ?? '';
    expect(secondSection).not.toContain('[truncated]');
    expect(secondSection).toContain('Results improve on all baselines.');
  });

  it('keeps the claim-kind taxonomy and the conservative tiebreak', () => {
    const { prompt } = buildBriefPrompt({ source, sections });

    // Regression: v1 left the four kinds undefined, so a normative sentence
    // could be presented as a `result`.
    expect(prompt).toContain('- `result` - an empirical outcome this section reports');
    expect(prompt).toContain('- `method` - how the work is done');
    expect(prompt).toContain('- `claim` - an assertion, argument, definition');
    expect(prompt).toContain('- `limitation` - something the authors acknowledge');
    expect(prompt).toContain('When a sentence could be read as either `result` or `claim`');
    expect(prompt).toContain('Never promote an introduction, background, or motivation sentence');
  });

  it('keeps the prompt file ASCII-only', () => {
    // CI check for the prompt contract: no smart quotes or em dashes.
    expect(promptSource).toMatch(/^[\x00-\x7F]*$/);
  });
});

describe('buildBriefPrompt local profile', () => {
  const localSections = [
    {
      id: 's1',
      charStart: 0,
      charEnd: 66,
      text: 'We introduce a routing policy. It sends each token to two experts.',
    },
  ];

  it('renders numbered sentences and returns brief-local@4', () => {
    const build = buildBriefPrompt({ source, sections: localSections, profile: 'local' });

    expect(build.promptVersion).toBe('brief-local@4');
    expect(build.promptVersion).toBe(LOCAL_PROMPT_VERSION);
    expect(build.prompt).toContain(
      '## id: s1\nrole: body\n0-66\n[1] We introduce a routing policy.\n[2] It sends each token to two experts.',
    );
    expect(build.prompt).toContain('"cites": [2, 5]');
    expect(build.prompt).toContain('## Worked example');
    expect(build.prompt).toContain('Never copy any text, numbers, or terms from this example');
    expect(build.localIndex?.[0]?.sentences).toEqual([
      'We introduce a routing policy.',
      'It sends each token to two experts.',
    ]);
  });

  it('asks for a result outcome marker and copied metric fields', () => {
    const { prompt } = buildBriefPrompt({ source, sections: localSections, profile: 'local' });

    expect(prompt).toContain('A `result` must report an outcome');
    expect(prompt).toContain('"metric": "accuracy"');
    expect(prompt).toContain('"value": "3.2 points"');
    expect(prompt).toContain('"comparison": "vs. the dense baseline"');
    expect(prompt).toContain('must appear in a cited sentence');
    expect(prompt).not.toContain('{{');
  });

  it('numbers the kept head and tail around the truncation line', () => {
    const text = Array.from(
      { length: 20 },
      (_, index) => `Sentence number ${index + 1} has several words in it.`,
    ).join(' ');
    const build = buildBriefPrompt({
      source,
      sections: [{ id: 's-long', charStart: 0, charEnd: text.length, text }],
      sectionCharBudget: 200,
      profile: 'local',
    });

    expect(build.truncation).toEqual([
      { sectionId: 's-long', charsSent: 200 - TRUNCATION_MARKER.length, charsTotal: text.length },
    ]);
    expect(build.prompt).toContain('\n[truncated]\n');
    const entry = build.localIndex?.[0];
    expect(entry).toBeDefined();
    if (entry === undefined) return;
    expect(entry.truncated).toBe(true);
    expect(entry.headSentenceCount).toBeGreaterThan(0);
    expect(entry.headSentenceCount).toBeLessThan(entry.sentences.length);
    entry.sentences.forEach((sentence, position) => {
      expect(build.prompt).toContain(`[${position + 1}] ${sentence}`);
    });
    expect(build.prompt).not.toContain(`[${entry.sentences.length + 1}] `);
  });

  it('leaves the standard profile unchanged', () => {
    const standard = buildBriefPrompt({ source, sections });
    const explicit = buildBriefPrompt({ source, sections, profile: 'standard' });

    expect(explicit.prompt).toBe(standard.prompt);
    expect(explicit.promptVersion).toBe(PROMPT_VERSION);
    expect(explicit.localIndex).toBeUndefined();
    expect(standard.prompt).not.toContain('[1] ');
  });

  it('maps a profile to its stored prompt version', () => {
    expect(promptVersionForProfile(undefined)).toBe(PROMPT_VERSION);
    expect(promptVersionForProfile('standard')).toBe(PROMPT_VERSION);
    expect(promptVersionForProfile('local')).toBe(LOCAL_PROMPT_VERSION);
  });
});

describe('buildLocalSynthesisPrompt', () => {
  const summaries = [
    {
      sectionId: 's1',
      summary: 'The method routes each token to two experts.',
      claims: [],
    },
    {
      sectionId: 's2',
      summary: 'Results hold across model sizes.',
      claims: [],
    },
  ];

  it('interpolates every placeholder from the v2 synthesis contract', () => {
    const prompt = buildLocalSynthesisPrompt({
      source: { ...source, abstract: 'Sparse routing keeps accuracy on three model sizes.' },
      sections: summaries,
    });

    expect(prompt).toContain('Title: Routing at Scale');
    expect(prompt).toContain('Authors: Ada Lovelace, Grace Hopper');
    expect(prompt).toContain('Year: 2024');
    expect(prompt).toContain('Abstract: Sparse routing keeps accuracy on three model sizes.');
    expect(prompt).toContain(
      '## id: s1\nThe method routes each token to two experts.\n\n## id: s2\nResults hold across model sizes.',
    );
    expect(prompt).not.toContain('{{');
  });

  it('asks for tldr, overview and tags with the hosted bounds', () => {
    const prompt = buildLocalSynthesisPrompt({ source, sections: summaries });

    expect(prompt).toContain('"tldr"');
    expect(prompt).toContain('"overview"');
    expect(prompt).toContain('"tags"');
    expect(prompt).toContain('at most 60 words');
    expect(prompt).toContain('at most 40 words');
    expect(prompt).toContain('at most 8 strings');
    expect(prompt).toContain('negative-result');
    expect(prompt).toContain('Abstract: Unknown');
  });

  it('renders a section summary without letting it fill a placeholder', () => {
    const prompt = buildLocalSynthesisPrompt({
      source,
      sections: [{ sectionId: 's1', summary: 'Literal {{TITLE}} text.', claims: [] }],
    });

    expect(prompt).toContain('## id: s1\nLiteral {{TITLE}} text.');
    expect(prompt).toContain('Title: Routing at Scale');
  });
});

describe('buildLongSectionPrompt', () => {
  it('uses brief-long@3, includes the worked example, and matches validator quote bounds', () => {
    expect(LONG_PROMPT_VERSION).toBe('brief-long@3');
    const build = buildLongSectionPrompt({
      source,
      section: { id: 's1', charStart: 0, charEnd: 120, text: 'We introduce a routing policy.' },
    });

    expect(build.promptVersion).toBe('brief-long@3');
    expect(build.prompt).toContain('6 to 60 words');
    expect(build.prompt).toContain('6 to 500 characters');
    expect(build.prompt).not.toContain('6 to 35 words');
    expect(build.prompt).toContain('## Worked example');
    expect(build.prompt).toContain('Never copy any text or numbers from this example');
    expect(build.prompt).not.toContain('{{');
  });
});
