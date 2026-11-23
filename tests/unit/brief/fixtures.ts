import type { Brief } from '../../../src/lib/brief/schema';

/** Section ids the fixture brief uses; prompts must supply the same ids. */
export const SECTION_IDS = ['s1', 's2'] as const;

/** A quote of exactly `words` whitespace-separated words. */
export function quoteWithWords(words: number): string {
  return Array.from({ length: words }, (_, index) => `w${index + 1}`).join(' ');
}

/** A grounded, schema-valid brief used as the baseline in tests. */
export function validBrief(): Brief {
  return {
    tldr: 'A short summary of the paper and its main contribution.',
    sections: [
      {
        sectionId: 's1',
        summary: 'The method section describes the routing approach.',
        claims: [
          {
            id: 'c1',
            text: 'The method routes each token to a subset of experts.',
            kind: 'method',
            quotes: [{ text: 'We use sparse routing with a top two policy', page: 2 }],
          },
          {
            id: 'c2',
            text: 'Sparse routing reduces compute per token.',
            kind: 'result',
            quotes: [{ text: 'Sparse routing reduces the compute needed per token by 40 percent' }],
          },
        ],
      },
      {
        sectionId: 's2',
        summary: 'The results show gains over dense baselines.',
        claims: [
          {
            id: 'c3',
            text: 'Gains hold across model sizes.',
            kind: 'result',
            quotes: [
              { text: 'Gains hold across all three model sizes and average 3.2 points higher' },
            ],
          },
        ],
      },
    ],
    terms: [{ term: 'sparse routing', definition: 'Routing each token to a few experts.' }],
    openQuestions: ['Does the gain survive at a larger scale?'],
    truncation: [],
  };
}
