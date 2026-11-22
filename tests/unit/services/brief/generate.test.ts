import { describe, expect, it } from 'vitest';
import { createMemoryRepository } from '../../../../src/db/memory';
import type { LlmProvider } from '../../../../src/services/llm/provider';
import { createMockProvider } from '../../../../src/services/llm/mock';
import {
  generateGroundedBrief,
  type GroundedBriefReady,
} from '../../../../src/services/brief/generate';
import type { BriefPromptSection } from '../../../../src/services/llm/prompts';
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

interface CountingProvider {
  provider: LlmProvider;
  calls: () => number;
}

/** The fixture brief always validates; the wrapper only counts provider calls. */
function countingProvider(): CountingProvider {
  const mock = createMockProvider({ brief: validBrief() });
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
});
