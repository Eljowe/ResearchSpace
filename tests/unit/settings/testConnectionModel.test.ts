/**
 * Copy and tone for the Settings → Providers connection result
 * (`features/settings/testConnectionModel`). Table-driven so every outcome
 * shape has one pinned line and one pinned token.
 */

import { describe, expect, it } from 'vitest';
import {
  MOCK_CONNECTION_LINE,
  connectionLine,
  connectionTone,
} from '../../../src/features/settings/testConnectionModel';
import type { ConnectionTestOutcome } from '../../../src/services/llm/testConnection';

interface Case {
  name: string;
  outcome: ConnectionTestOutcome;
  line: string;
  tone: 'ok' | 'error';
}

const CASES: readonly Case[] = [
  {
    name: 'a hosted provider reports its latency',
    outcome: {
      status: 'ok',
      provider: 'anthropic',
      model: 'claude-haiku-4-5',
      latencyMs: 120,
      detail: 'Answered in 120 ms.',
    },
    line: 'Answered in 120 ms.',
    tone: 'ok',
  },
  {
    name: 'the mock reports the fixed sentence, not a zero latency',
    outcome: {
      status: 'ok',
      provider: 'mock',
      model: 'mock',
      latencyMs: 0,
      detail: MOCK_CONNECTION_LINE,
    },
    line: MOCK_CONNECTION_LINE,
    tone: 'ok',
  },
  {
    name: 'a missing key shows the code and the actionable message',
    outcome: {
      status: 'failed',
      code: 'E_LLM_AUTH',
      message: 'No API key is stored for this provider. Add one in Settings → Providers.',
    },
    line: 'E_LLM_AUTH: No API key is stored for this provider. Add one in Settings → Providers.',
    tone: 'error',
  },
  {
    name: 'a timeout shows its code',
    outcome: {
      status: 'failed',
      code: 'E_LLM_TIMEOUT',
      message: 'The provider took too long to answer.',
    },
    line: 'E_LLM_TIMEOUT: The provider took too long to answer.',
    tone: 'error',
  },
  {
    name: 'an unknown failure shows E_INTERNAL',
    outcome: { status: 'failed', code: 'E_INTERNAL', message: 'socket closed' },
    line: 'E_INTERNAL: socket closed',
    tone: 'error',
  },
];

describe('connectionLine', () => {
  it.each(CASES)('$name', ({ outcome, line }) => {
    expect(connectionLine(outcome)).toBe(line);
  });
});

describe('connectionTone', () => {
  it.each(CASES)('$name', ({ outcome, tone }) => {
    expect(connectionTone(outcome)).toBe(tone);
  });
});
