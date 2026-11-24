/**
 * Copy and tone for the Settings → Providers "Test connection" result.
 *
 * Pure formatting: the service returns codes, numbers and a provider id; this
 * module turns them into the one line under the button. No React, no I/O.
 */

import type { ConnectionTestOutcome } from '../../services/llm/testConnection';

/** Same sentence the service carries; both surfaces are user-facing copy. */
export const MOCK_CONNECTION_LINE =
  'Mock answers from offline fixtures; no request leaves this machine.';

/**
 * The result line: a latency for a real provider, the fixed mock sentence for
 * the mock, or `<code>: <message>` for a failure.
 */
export function connectionLine(outcome: ConnectionTestOutcome): string {
  if (outcome.status === 'ok') {
    if (outcome.provider === 'mock') return MOCK_CONNECTION_LINE;
    return `Answered in ${outcome.latencyMs} ms.`;
  }
  return `${outcome.code}: ${outcome.message}`;
}

/** Which existing token the result line uses. */
export function connectionTone(outcome: ConnectionTestOutcome): 'ok' | 'error' {
  return outcome.status === 'ok' ? 'ok' : 'error';
}
