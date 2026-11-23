import { describe, expect, it } from 'vitest';
import { resolveQuote } from '../../../../src/lib/anchor/resolve';
import { buildDocIndex } from '../../../../src/lib/anchor/docIndex';
import type { PaperLayout } from '../../../../src/lib/anchor/types';
import { sampleArticleText } from '../../../../src/db/seed';
import { briefSchema } from '../../../../src/services/llm/provider';
import { buildMockBrief, createMockProvider } from '../../../../src/services/llm/mock';
import { getProvider, listInstalledProviders } from '../../../../src/services/llm/registry';
import { validBrief } from '../../brief/fixtures';

const request = {
  sourceId: 'src-001',
  title: 'Sparse Routing in Transformer Language Models: An Empirical Study',
  text: sampleArticleText,
};

const layout: PaperLayout = {
  pageCount: 1,
  pages: [{ page: 1, width: 595, height: 842 }],
  items: [
    {
      page: 1,
      x: 72,
      y: 72,
      w: 451,
      h: 12,
      str: sampleArticleText,
      charStart: 0,
      charEnd: sampleArticleText.length,
      fontSize: 11,
      bold: false,
    },
  ],
};
const doc = buildDocIndex({ docText: sampleArticleText, layout });

describe('mock provider', () => {
  it('returns a schema-valid brief grounded in the source text', () => {
    const brief = buildMockBrief(request);
    const parsed = briefSchema.parse(brief);

    expect(parsed.sections.length).toBe(2);
    const claims = parsed.sections.flatMap((section) => section.claims);
    expect(claims.length).toBe(5);
    expect(new Set(claims.map((claim) => claim.kind)).size).toBeGreaterThan(1);

    for (const claim of claims) {
      const quote = claim.quotes[0];
      expect(quote).toBeDefined();
      const resolved = resolveQuote(doc, quote?.text ?? '');
      expect(resolved?.method).toBe('exact');
    }
  });

  it('is deterministic', () => {
    expect(buildMockBrief(request)).toEqual(buildMockBrief(request));
  });

  it('does not fabricate the v4 overview or tags', () => {
    const parsed = briefSchema.parse(buildMockBrief(request));

    expect(parsed.overview).toBeUndefined();
    expect(parsed.tags).toBeUndefined();
    for (const claim of parsed.sections.flatMap((section) => section.claims)) {
      expect(claim.metric).toBeUndefined();
      expect(claim.value).toBeUndefined();
      expect(claim.comparison).toBeUndefined();
    }
  });

  it('labels fixture claims by their meaning, not their position', () => {
    const brief = buildMockBrief(request);
    const kinds = brief.sections.flatMap((section) => section.claims).map((claim) => claim.kind);

    // Two assertions, two reported outcomes, one procedure sentence.
    expect(kinds).toEqual(['claim', 'result', 'method', 'result', 'claim']);
  });

  it('answers chat without a network', async () => {
    const provider = createMockProvider();
    const reply = await provider.chat({ messages: [{ role: 'user', content: 'summarise this' }] });

    expect(reply).toContain('[mock]');
    expect(reply).toContain('summarise this');
  });

  it('completes with a schema-valid fixture brief', async () => {
    const provider = createMockProvider({
      usage: { inputTokens: 7, outputTokens: 3 },
    });

    const result = await provider.complete({
      model: 'mock',
      system: 'system',
      user: '## id: s1\n0-10\nSome section text.',
      maxOutputTokens: 100,
      temperature: 0,
    });

    expect(result.usage).toEqual({ inputTokens: 7, outputTokens: 3 });
    expect(result.finishReason).toBe('stop');
    const parsed = briefSchema.parse(JSON.parse(result.text) as unknown);
    expect(parsed.sections[0]?.sectionId).toBe('s1');
    expect(parsed.sections[0]?.claims[0]?.quotes.length).toBe(1);
  });

  it('invalid-once mode returns malformed JSON first, then a valid brief', async () => {
    const provider = createMockProvider({ mode: 'invalid-once', brief: validBrief() });
    const request = {
      model: 'mock',
      system: 'system',
      user: '## id: s1\n0-10\nSome section text.',
      maxOutputTokens: 100,
      temperature: 0,
    };

    const first = await provider.complete(request);
    expect(() => JSON.parse(first.text)).toThrow();

    const second = await provider.complete(request);
    expect(briefSchema.safeParse(JSON.parse(second.text) as unknown).success).toBe(true);
  });
});

describe('provider registry', () => {
  it('exposes mock and rejects unavailable providers', () => {
    expect(listInstalledProviders().map((provider) => provider.id)).toEqual(['mock']);
    expect(getProvider('mock').label).toBe('Mock (offline fixtures)');
    expect(() => getProvider('anthropic')).toThrow(/not available/);
  });
});
