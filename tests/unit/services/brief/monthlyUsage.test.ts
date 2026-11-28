/**
 * LLM-07: the monthly budget snapshot is a session cache, so a brief that was
 * just stored must invalidate it. Otherwise the next click checks a stale total
 * and can pass a budget the run has already exhausted.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));

vi.mock('../../../../src/services/ipc', () => ({
  isTauriRuntime: () => true,
  invoke: invokeMock,
}));

import { createMemoryRepository } from '../../../../src/db/memory';
import type { MonthUsage } from '../../../../src/services/contracts';
import {
  generateGroundedBrief,
  monthlyUsage,
  resetMonthlyUsageCache,
} from '../../../../src/services/brief/generate';
import { createMockProvider } from '../../../../src/services/llm/mock';
import type { BriefPromptSection } from '../../../../src/services/llm/prompts';
import { validBrief } from '../../brief/fixtures';
import { buildDoc } from '../../anchor/helpers';

const FIRST = 'We use sparse routing with a top two policy.';
const SECOND = 'Sparse routing reduces the compute needed per token.';
const THIRD = 'Gains hold across all three model sizes studied.';
const DOC_TEXT = [FIRST, SECOND, THIRD].join(' ');
const DOC_INDEX = buildDoc([FIRST, SECOND, THIRD], { perPage: 3 });

const FIRST_END = FIRST.length + 1 + SECOND.length;
const SECTIONS: BriefPromptSection[] = [
  { id: 's1', charStart: 0, charEnd: FIRST_END, text: DOC_TEXT.slice(0, FIRST_END) },
  {
    id: 's2',
    charStart: FIRST_END + 1,
    charEnd: DOC_TEXT.length,
    text: DOC_TEXT.slice(FIRST_END + 1),
  },
];

function monthUsage(calls: number): MonthUsage {
  return {
    month: '2026-11',
    calls,
    inputTokens: calls * 10,
    outputTokens: calls * 5,
    models: [
      {
        provider: 'mock',
        model: 'mock-model',
        calls,
        inputTokens: calls * 10,
        outputTokens: calls * 5,
      },
    ],
  };
}

beforeEach(() => {
  resetMonthlyUsageCache();
  invokeMock.mockReset();
});

describe('monthly usage cache', () => {
  it('re-reads this month after a brief is stored', async () => {
    invokeMock.mockResolvedValueOnce(monthUsage(0)).mockResolvedValueOnce(monthUsage(1));
    expect((await monthlyUsage()).calls).toBe(0);
    // The second check within the session reuses the snapshot.
    expect((await monthlyUsage()).calls).toBe(0);
    expect(invokeMock).toHaveBeenCalledTimes(1);

    const result = await generateGroundedBrief({
      sourceId: 'src-monthly-usage',
      docIndex: DOC_INDEX,
      sections: SECTIONS,
      provider: createMockProvider({ brief: validBrief() }),
      source: { title: 'Routing at Scale' },
      model: 'mock-model',
      repository: createMemoryRepository(),
    });
    expect(result.status).toBe('ready');
    // Storing the brief did not itself issue a usage read...
    expect(invokeMock).toHaveBeenCalledTimes(1);

    // ...but the next budget check must see the brief the run just wrote.
    expect((await monthlyUsage()).calls).toBe(1);
    expect(invokeMock).toHaveBeenCalledTimes(2);
  });

  it('keeps the snapshot when generation fails before persisting', async () => {
    invokeMock.mockResolvedValueOnce(monthUsage(0));
    await monthlyUsage();
    expect(invokeMock).toHaveBeenCalledTimes(1);

    const result = await generateGroundedBrief({
      sourceId: 'src-monthly-usage-failed',
      docIndex: DOC_INDEX,
      sections: SECTIONS,
      provider: {
        ...createMockProvider({ brief: validBrief() }),
        complete: async () => {
          throw new Error('provider unavailable');
        },
      },
      source: { title: 'Routing at Scale' },
      model: 'mock-model',
      repository: createMemoryRepository(),
    });
    expect(result.status).toBe('failed');

    // No row was stored, so nothing invalidates the cached month total.
    expect((await monthlyUsage()).calls).toBe(0);
    expect(invokeMock).toHaveBeenCalledTimes(1);
  });
});
