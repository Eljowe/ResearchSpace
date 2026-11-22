import { describe, expect, it } from 'vitest';
import promptSource from '../../../../prompts/brief.v3.md?raw';
import {
  LOCAL_PROMPT_VERSION,
  PROMPT_VERSION,
  SECTION_CHAR_BUDGET,
  TRUNCATION_MARKER,
  buildBriefPrompt,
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
  it('uses brief@3 and leaves no placeholder behind', () => {
    expect(PROMPT_VERSION).toBe('brief@3');
    const { prompt, promptVersion } = buildBriefPrompt({ source, sections });

    expect(promptVersion).toBe('brief@3');
    expect(prompt).toContain('6 to 35 words');
    expect(prompt).not.toContain('{{');
  });

  it('interpolates title, authors, and year', () => {
    const { prompt } = buildBriefPrompt({ source, sections });

    expect(prompt).toContain('Title: Routing at Scale');
    expect(prompt).toContain('Authors: Ada Lovelace, Grace Hopper');
    expect(prompt).toContain('Year: 2024');
  });

  it('falls back to Unknown for missing metadata', () => {
    const { prompt } = buildBriefPrompt({ source: { title: '  ' }, sections });

    expect(prompt).toContain('Title: Untitled');
    expect(prompt).toContain('Authors: Unknown');
    expect(prompt).toContain('Year: Unknown');
  });

  it('renders each section as id, char range, then text', () => {
    const { prompt, truncatedSectionIds } = buildBriefPrompt({ source, sections });

    expect(prompt).toContain('## id: s1\n0-120\nWe introduce a routing policy.');
    expect(prompt).toContain('## id: s2\n120-400\nResults improve on all baselines.');
    expect(truncatedSectionIds).toEqual([]);
  });

  it('states the character budget in the prompt', () => {
    const { prompt } = buildBriefPrompt({ source, sections });

    expect(prompt).toContain(`${SECTION_CHAR_BUDGET} characters`);
    expect(prompt).toContain('[truncated]');
  });

  it('truncates a 20k-character section in the middle and lists it', () => {
    const longText = 'a'.repeat(20_000);
    const { prompt, truncatedSectionIds } = buildBriefPrompt({
      source,
      sections: [{ id: 's-long', charStart: 0, charEnd: longText.length, text: longText }],
    });

    expect(truncatedSectionIds).toEqual(['s-long']);
    expect(prompt).toContain(TRUNCATION_MARKER.trim());
    expect(prompt).not.toContain(longText);
    expect(prompt.length).toBeLessThan(20_000);
    expect(prompt).toContain('## id: s-long');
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

    expect(atBudget.truncatedSectionIds).toEqual([]);
    expect(overBudget.truncatedSectionIds).toEqual(['s2']);
  });

  it('caps sections at 12000 characters when no override is given', () => {
    const longText = 'e'.repeat(5_000);
    const { prompt, truncatedSectionIds } = buildBriefPrompt({
      source,
      sections: [{ id: 's-default', charStart: 0, charEnd: longText.length, text: longText }],
    });

    expect(SECTION_CHAR_BUDGET).toBe(12_000);
    expect(prompt).toContain('Each section is capped at 12000 characters');
    expect(truncatedSectionIds).toEqual([]);
  });

  it('uses an explicit section budget for truncation and the note', () => {
    const longText = 'd'.repeat(5_000);
    const { prompt, truncatedSectionIds } = buildBriefPrompt({
      source,
      sections: [{ id: 's-local', charStart: 0, charEnd: longText.length, text: longText }],
      sectionCharBudget: 2_000,
    });

    expect(prompt).toContain('Each section is capped at 2000 characters');
    expect(prompt).toContain('[truncated]');
    expect(prompt).not.toContain(longText);
    expect(truncatedSectionIds).toEqual(['s-local']);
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

  it('renders numbered sentences and returns brief-local@1', () => {
    const build = buildBriefPrompt({ source, sections: localSections, profile: 'local' });

    expect(build.promptVersion).toBe('brief-local@1');
    expect(build.promptVersion).toBe(LOCAL_PROMPT_VERSION);
    expect(build.prompt).toContain(
      '## id: s1\n0-66\n[1] We introduce a routing policy.\n[2] It sends each token to two experts.',
    );
    expect(build.prompt).toContain('"cites": [2, 5]');
    expect(build.localIndex?.[0]?.sentences).toEqual([
      'We introduce a routing policy.',
      'It sends each token to two experts.',
    ]);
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

    expect(build.truncatedSectionIds).toEqual(['s-long']);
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
