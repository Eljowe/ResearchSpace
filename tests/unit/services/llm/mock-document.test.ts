import { describe, expect, it } from 'vitest';
import { buildDocIndex } from '../../../../src/lib/anchor/docIndex';
import { resolveQuote } from '../../../../src/lib/anchor/resolve';
import type { DocIndex, LayoutItem } from '../../../../src/lib/anchor/types';
import { briefSchema, type Brief, type ClaimKind } from '../../../../src/lib/brief/schema';
import { normalize } from '../../../../src/lib/text/normalize';
import { PLANTED_QUOTE, createMockProvider } from '../../../../src/services/llm/mock';
import { buildBriefPrompt } from '../../../../src/services/llm/prompts';

const SECTION_BODIES = [
  'Alpha routing assigns each token to a small subset of experts in the network. ' +
    'Beta balancing keeps expert utilisation inside a narrow band during training. ' +
    'Gamma capacity controls how many tokens each expert processes at once. ' +
    'Delta initialisation stabilises the router during the first training steps. ' +
    'Epsilon monitoring tracks entropy across all layers and batches. ' +
    'Zeta evaluation compares sparse models with dense baselines carefully.',
  'Theta gating selects the top two experts for every input token. ' +
    'Iota dispatch sends tokens to the chosen experts without duplication. ' +
    'Kappa combination merges expert outputs with learned gate weights. ' +
    'Lambda regularisation penalises uneven routing across the expert pool. ' +
    'Mu analysis reports routing entropy for each layer separately. ' +
    'Nu discussion relates these findings to earlier mixture models.',
  'Xi experiments vary the number of experts from eight to sixty four. ' +
    'Omicron baselines match activated parameters across every comparison. ' +
    'Pi results show lower validation loss at the same compute budget. ' +
    'Rho ablations remove the balancing loss and observe degraded perplexity. ' +
    'We run every configuration on identical hardware with a fixed random seed per batch. ' +
    'The sparse models improve validation loss by 12 percent relative to the dense baseline. ' +
    'Sigma robustness checks repeat each run with three different seeds. ' +
    'Tau conclusion argues that routing stability depends on tuning.',
] as const;

const prompt = buildBriefPrompt({
  source: { title: 'Document mode fixture', authors: ['Ada Lovelace'], year: 2024 },
  sections: SECTION_BODIES.map((text, index) => ({
    id: `s${index + 1}`,
    charStart: index * 1000,
    charEnd: index * 1000 + text.length,
    text,
  })),
}).prompt;

const request = {
  model: 'mock',
  system: 'system',
  user: prompt,
  maxOutputTokens: 2000,
  temperature: 0,
};

function buildDoc(bodies: readonly string[]): DocIndex {
  const items: LayoutItem[] = [];
  let docText = '';

  bodies.forEach((body, index) => {
    if (index > 0) docText += '\n\n';
    const charStart = docText.length;
    docText += body;
    items.push({
      page: index + 1,
      x: 72,
      y: 72,
      w: 450,
      h: 12,
      str: body,
      charStart,
      charEnd: docText.length,
      fontSize: 11,
      bold: false,
    });
  });

  return buildDocIndex({
    docText,
    layout: {
      pageCount: bodies.length,
      pages: bodies.map((_, index) => ({ page: index + 1, width: 595, height: 842 })),
      items,
    },
  });
}

interface FlatClaim {
  sectionId: string;
  claimIndex: number;
  text: string;
  kind: ClaimKind;
}

function flatClaims(brief: Brief): FlatClaim[] {
  const flat: FlatClaim[] = [];
  for (const section of brief.sections) {
    for (const claim of section.claims) {
      flat.push({
        sectionId: section.sectionId,
        claimIndex: flat.length,
        text: claim.quotes[0]?.text ?? '',
        kind: claim.kind,
      });
    }
  }
  return flat;
}

function documentProvider(): ReturnType<typeof createMockProvider> {
  return createMockProvider({ mode: 'document' });
}

async function completeWith(provider: ReturnType<typeof createMockProvider>): Promise<Brief> {
  const result = await provider.complete(request);
  return briefSchema.parse(JSON.parse(result.text) as unknown);
}

async function completeDocument(): Promise<Brief> {
  return completeWith(documentProvider());
}

describe('mock document mode', () => {
  it('quotes only text that appears in the matching section, except the stress cases', async () => {
    const brief = await completeDocument();
    const doc = buildDoc(SECTION_BODIES);
    const bodyById = new Map(
      SECTION_BODIES.map((body, index) => [`s${index + 1}`, normalize(body).norm]),
    );

    const claims = flatClaims(brief);
    expect(claims).toHaveLength(SECTION_BODIES.length * 2);

    for (const entry of claims) {
      if (entry.claimIndex === 1) continue; // planted
      if ((entry.claimIndex + 1) % 3 === 0) {
        // Drifted: deliberately no longer verbatim, but still fuzzy-resolvable.
        const body = bodyById.get(entry.sectionId) ?? '';
        expect(body.includes(normalize(entry.text).norm)).toBe(false);
        const match = resolveQuote(doc, entry.text);
        expect(match?.method).toBe('fuzzy');
        continue;
      }

      const body = bodyById.get(entry.sectionId) ?? '';
      expect(body.includes(normalize(entry.text).norm)).toBe(true);
      expect(resolveQuote(doc, entry.text)?.method).toBe('exact');
    }
  });

  it('plants a fixed quote on the second claim that is in no section', async () => {
    const brief = await completeDocument();
    const claims = flatClaims(brief);

    expect(claims[1]?.text).toBe(PLANTED_QUOTE);
    expect(claims[1]?.kind).toBe('claim');
    for (const body of SECTION_BODIES) {
      expect(normalize(body).norm.includes(normalize(PLANTED_QUOTE).norm)).toBe(false);
    }
    expect(resolveQuote(buildDoc(SECTION_BODIES), PLANTED_QUOTE)).toBeNull();
  });

  it('classifies kinds from the quoted sentence, not from its position', async () => {
    const brief = await completeDocument();
    const claims = flatClaims(brief);

    // The old positional rotation put "limitation" here; the sentence is a
    // procedure description, so it must be a method.
    expect(claims[4]?.text).toContain('We run every configuration');
    expect(claims[4]?.kind).toBe('method');
    // A section that reports an outcome still yields a result.
    expect(claims[5]?.kind).toBe('result');
  });

  it('rotates picks between completions so section regeneration changes claims', async () => {
    const provider = documentProvider();
    const first = flatClaims(await completeWith(provider));
    const second = flatClaims(await completeWith(provider));

    for (let sectionIndex = 0; sectionIndex < SECTION_BODIES.length; sectionIndex += 1) {
      const sectionId = `s${sectionIndex + 1}`;
      const firstQuotes = first
        .filter((claim) => claim.sectionId === sectionId)
        .map((claim) => claim.text);
      const secondQuotes = second
        .filter((claim) => claim.sectionId === sectionId)
        .map((claim) => claim.text);

      expect(secondQuotes).not.toEqual(firstQuotes);
    }
  });
});
