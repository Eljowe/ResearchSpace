import { describe, expect, it } from 'vitest';
import { resolveQuote } from '../../../../src/lib/anchor/resolve';
import { sampleArticleText } from '../../../../src/db/seed';
import { briefSchema } from '../../../../src/services/llm/provider';
import { buildMockBrief, createMockProvider } from '../../../../src/services/llm/mock';
import { getProvider, listInstalledProviders } from '../../../../src/services/llm/registry';

const request = {
  sourceId: 'src-001',
  title: 'Sparse Routing in Transformer Language Models: An Empirical Study',
  text: sampleArticleText,
};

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
      const resolved = resolveQuote(request.text, quote?.text ?? '');
      expect(resolved?.method).toBe('exact');
    }
  });

  it('is deterministic', () => {
    expect(buildMockBrief(request)).toEqual(buildMockBrief(request));
  });

  it('answers chat without a network', async () => {
    const provider = createMockProvider();
    const reply = await provider.chat({ messages: [{ role: 'user', content: 'summarise this' }] });

    expect(reply).toContain('[mock]');
    expect(reply).toContain('summarise this');
  });
});

describe('provider registry', () => {
  it('exposes mock and rejects unavailable providers', () => {
    expect(listInstalledProviders().map((provider) => provider.id)).toEqual(['mock']);
    expect(getProvider('mock').label).toBe('Mock (offline fixtures)');
    expect(() => getProvider('anthropic')).toThrow(/not available/);
  });
});
