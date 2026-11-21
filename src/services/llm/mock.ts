import { splitSentences, truncateWords } from '../../lib/text/sentences';
import type { Brief, Claim, ClaimKind, LlmProvider, SummariseRequest } from './provider';

/**
 * Deterministic offline provider. It performs no inference: claims are
 * extracted from real sentences of the supplied text so the grounding flow
 * (quote -> anchor -> highlight) can be exercised without a model.
 */

const PICKS = [0, 2, 4, 6, 8];
const KINDS: readonly ClaimKind[] = ['claim', 'method', 'result', 'claim', 'limitation'];

const FALLBACK_SENTENCE =
  'No source text was supplied, so the mock provider has nothing to ground against.';

function uppercaseTerms(text: string): string[] {
  const seen = new Set<string>();
  for (const match of text.matchAll(/\b[A-Z][A-Z0-9]{1,}\b/g)) {
    const term = match[0];
    if (term.length >= 2) seen.add(term);
    if (seen.size >= 4) break;
  }
  return [...seen];
}

export function buildMockBrief(request: SummariseRequest): Brief {
  const sentences = splitSentences(request.text);
  const picked: string[] = [];

  for (const index of PICKS) {
    const sentence = sentences[index];
    if (sentence !== undefined) picked.push(sentence);
  }

  const quotes = picked.length >= 2 ? picked : sentences.slice(0, 4);
  if (quotes.length === 0) quotes.push(FALLBACK_SENTENCE);

  const claims: Claim[] = quotes.map((quote, index) => ({
    id: `c${index + 1}`,
    text: quote.replace(/[.!?]+$/, ''),
    kind: KINDS[index % KINDS.length] ?? 'claim',
    quotes: [{ text: quote, page: 1 }],
  }));

  const splitAt = Math.max(1, Math.ceil(claims.length / 2));
  const first = claims.slice(0, splitAt);
  const second = claims.slice(splitAt);

  const terms = uppercaseTerms(request.text);
  const tldr =
    `Mock brief for “${request.title}”. Claims are verbatim sentences extracted offline ` +
    `from the document, so every quote can be resolved back to its source position.`;

  return {
    tldr,
    sections: [
      {
        sectionId: 'findings',
        summary: 'The statements below are quoted directly from the paper.',
        claims: first,
      },
      ...(second.length > 0
        ? [
            {
              sectionId: 'details',
              summary: 'Supporting detail, also grounded in the source text.',
              claims: second,
            },
          ]
        : []),
    ],
    terms:
      terms.length > 0
        ? terms.map((term) => ({ term }))
        : [
            {
              term: 'mock provider',
              definition: 'Deterministic offline fixture; no model is called.',
            },
          ],
    openQuestions: [
      'How does routing behaviour change at model sizes beyond those reported here?',
      'Which ablations would separate the effect of the balancing loss from the router initialisation?',
      'Do the reported efficiency gains hold for inference as well as training?',
    ],
  };
}

export function createMockProvider(): LlmProvider {
  return {
    id: 'mock',
    label: 'Mock (offline fixtures)',
    async summarise(request: SummariseRequest): Promise<Brief> {
      return buildMockBrief(request);
    },
    async chat(request): Promise<string> {
      const lastUser = [...request.messages].reverse().find((message) => message.role === 'user');
      const asked = lastUser === undefined ? 'nothing yet' : truncateWords(lastUser.content, 20);
      return (
        `[mock] Offline fixture response. You said: “${asked}”. ` +
        'This build ships no network provider, so no source text leaves the machine.'
      );
    },
  };
}
