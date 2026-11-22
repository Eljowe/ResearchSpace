import { describe, expect, it } from 'vitest';
import { classifyMockKind, PLANTED_QUOTE } from '../../../../src/services/llm/mock';
import type { ClaimKind } from '../../../../src/services/llm/provider';

interface KindCase {
  name: string;
  sentence: string;
  sectionHint?: string;
  kind: ClaimKind;
}

const CASES: readonly KindCase[] = [
  {
    name: 'a requirement in the reported sentence shape is a claim',
    sentence:
      'To be effective, HISs CISs must accommodate complex workflows and comply with strict legal, ethical, and regulatory requirements',
    kind: 'claim',
  },
  {
    name: 'normative wording stays a claim even with a figure',
    sentence:
      'Health systems must keep audit latency under 200 milliseconds while remaining within budget.',
    kind: 'claim',
  },
  {
    name: 'a numbered finding is a result',
    sentence:
      'The sparse models reach the same validation loss as their dense counterparts with 38 percent fewer floating point operations per token.',
    kind: 'result',
  },
  {
    name: '"we find" is a result',
    sentence: 'We find that a small auxiliary loss keeps expert utilisation within a narrow band.',
    kind: 'result',
  },
  {
    name: '"results show" is a result',
    sentence: 'Results show lower validation loss at the same compute budget.',
    kind: 'result',
  },
  {
    name: '"ablations show" is a result',
    sentence:
      'Ablations show that removing the balancing loss degrades perplexity by roughly five percent.',
    kind: 'result',
  },
  {
    name: 'a method-section sentence is a method',
    sentence: 'Our sparse models use 64 experts with a top-2 routing policy.',
    sectionHint: 'methods',
    kind: 'method',
  },
  {
    name: 'procedure wording is a method without a heading',
    sentence: 'We train all models on the same token corpus and hold the schedule fixed.',
    kind: 'method',
  },
  {
    name: 'a limitation-section sentence is a limitation',
    sentence: 'The study leaves untested whether routing gains hold beyond the three model sizes.',
    sectionHint: 'limitations',
    kind: 'limitation',
  },
  {
    name: 'a limitation marker is a limitation without a heading',
    sentence:
      'The evaluation cannot establish gains beyond 64 experts, which we leave to future work.',
    kind: 'limitation',
  },
  {
    name: 'an introduction never promotes "we find" to a result',
    sentence: 'We find that routing improves efficiency across model sizes.',
    sectionHint: 'introduction',
    kind: 'claim',
  },
  {
    name: 'an ambiguous sentence defaults to a claim',
    sentence: 'Sparse routing has become a practical way to scale transformer language models.',
    kind: 'claim',
  },
  {
    name: 'the planted not-found quote is a claim',
    sentence: PLANTED_QUOTE,
    kind: 'claim',
  },
];

describe('classifyMockKind', () => {
  it.each(CASES)('$name', ({ sentence, sectionHint, kind }) => {
    expect(classifyMockKind(sentence, sectionHint)).toBe(kind);
  });
});
