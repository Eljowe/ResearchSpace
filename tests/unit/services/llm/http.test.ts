import { describe, expect, it } from 'vitest';
import { LlmProviderError } from '../../../../src/services/llm/errors';
import { LLM_MAX_ATTEMPTS, postJson, type FetchLike } from '../../../../src/services/llm/http';

/** A fake provider label; the transport never inspects the real one. */
const LABEL = 'Test provider';
/** Stands in for prompt text: no failure message may echo it. */
const PROMPT_SENTINEL = 'SECRET PAPER TEXT';

interface FetchCall {
  url: string;
  init: RequestInit;
}

interface ScriptedFetch {
  fetchImpl: FetchLike;
  calls: FetchCall[];
}

function jsonResponse(payload: unknown, status: number): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function textResponse(text: string, status: number): Response {
  return new Response(text, { status, headers: { 'content-type': 'text/plain' } });
}

/**
 * A transport script: each call consumes one factory, so a retried request
 * gets a fresh `Response` and its body is still readable.
 */
function scriptedFetch(steps: readonly (() => Response)[]): ScriptedFetch {
  const queue = [...steps];
  const calls: FetchCall[] = [];

  const fetchImpl: FetchLike = async (url, init) => {
    calls.push({ url, init });
    const next = queue.shift();
    if (next === undefined) throw new Error('the fetch script ran out of responses');
    return next();
  };

  return { fetchImpl, calls };
}

interface PostOutcome {
  error: LlmProviderError;
  calls: FetchCall[];
}

interface FailureOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  retryDelaysMs?: readonly number[];
}

/** Runs one `postJson` call against the script and returns its typed failure. */
async function failureOf(
  steps: readonly (() => Response)[],
  options: FailureOptions = {},
): Promise<PostOutcome> {
  const script = scriptedFetch(steps);

  let caught: unknown;
  try {
    await postJson({
      url: 'https://provider.example/v1/messages',
      headers: { 'content-type': 'application/json' },
      body: { prompt: PROMPT_SENTINEL },
      label: LABEL,
      fetchImpl: script.fetchImpl,
      retryDelaysMs: options.retryDelaysMs ?? [0],
      timeoutMs: options.timeoutMs ?? 1000,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
  } catch (error) {
    caught = error;
  }

  if (!(caught instanceof LlmProviderError)) throw new Error('expected an LlmProviderError');
  return { error: caught, calls: script.calls };
}

/**
 * A transport that never answers and rejects only when the request signal
 * aborts, as `fetch` does. The optional hook runs once the call is in flight.
 */
function hangingFetch(onCall?: () => void): { fetchImpl: FetchLike; calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  const fetchImpl: FetchLike = (_url, init) =>
    new Promise<Response>((_resolve, reject) => {
      calls.push({ url: String(_url), init });
      const signal = init.signal;
      const onAbort = (): void => {
        reject(new Error('the request was aborted'));
      };
      if (signal?.aborted === true) {
        onAbort();
        return;
      }
      signal?.addEventListener('abort', onAbort, { once: true });
      onCall?.();
    });
  return { fetchImpl, calls };
}

/** Runs `postJson` with a chosen transport and returns its typed failure. */
async function failureWith(
  fetchImpl: FetchLike,
  options: FailureOptions = {},
): Promise<PostOutcome> {
  const calls: FetchCall[] = [];
  const tracking: FetchLike = (url, init) => {
    calls.push({ url, init });
    return fetchImpl(url, init);
  };

  let caught: unknown;
  try {
    await postJson({
      url: 'https://provider.example/v1/messages',
      headers: { 'content-type': 'application/json' },
      body: { prompt: PROMPT_SENTINEL },
      label: LABEL,
      fetchImpl: tracking,
      retryDelaysMs: options.retryDelaysMs ?? [0],
      timeoutMs: options.timeoutMs ?? 1000,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
  } catch (error) {
    caught = error;
  }

  if (!(caught instanceof LlmProviderError)) throw new Error('expected an LlmProviderError');
  return { error: caught, calls };
}

describe('postJson context-length mapping', () => {
  it.each([
    {
      name: 'an OpenAI-compatible context_length_exceeded code',
      step: (): Response =>
        jsonResponse(
          {
            error: {
              message: "This model's maximum context length is 128000 tokens.",
              type: 'invalid_request_error',
              code: 'context_length_exceeded',
            },
          },
          400,
        ),
      details: { provider: LABEL },
    },
    {
      name: 'a context_length_exceeded code with an unrelated message',
      step: (): Response =>
        jsonResponse({ error: { message: 'Bad request', code: 'context_length_exceeded' } }, 400),
      details: { provider: LABEL },
    },
    {
      name: 'an Anthropic prompt-is-too-long 413',
      step: (): Response =>
        jsonResponse(
          {
            type: 'error',
            error: {
              type: 'invalid_request_error',
              message: 'prompt is too long: 214285 tokens > 200000 maximum',
            },
          },
          413,
        ),
      details: { provider: LABEL, limitTokens: 200_000, promptTokens: 214_285 },
    },
    {
      name: 'a Google token-count 400',
      step: (): Response =>
        jsonResponse(
          {
            error: {
              code: 400,
              message:
                'The input token count (2,100,000) exceeds the maximum number of tokens allowed (2,097,152).',
              status: 'INVALID_ARGUMENT',
            },
          },
          400,
        ),
      details: { provider: LABEL },
    },
    {
      name: 'a plain-text 400 that is not JSON',
      step: (): Response => textResponse('prompt is too long: 210000 tokens > 200000 maximum', 400),
      details: { provider: LABEL, limitTokens: 200_000, promptTokens: 210_000 },
    },
    {
      name: 'a body that states limit and prompt size numerically',
      step: (): Response =>
        jsonResponse(
          {
            error: {
              code: 'context_length_exceeded',
              message: 'too many tokens',
              limit: 8192,
              prompt_tokens: 9000,
            },
          },
          400,
        ),
      details: { provider: LABEL, limitTokens: 8192, promptTokens: 9000 },
    },
  ])('maps $name to E_LLM_CONTEXT on the first call', async ({ step, details }) => {
    const { error, calls } = await failureOf([step]);

    expect(error.code).toBe('E_LLM_CONTEXT');
    expect(calls).toHaveLength(1);
    expect(error.details).toEqual(details);
    expect(error.message).not.toContain(PROMPT_SENTINEL);
    expect(JSON.stringify(error)).not.toContain(PROMPT_SENTINEL);
  });

  it.each([
    {
      name: 'a 400 with a payload-size message and no token language',
      step: (): Response => jsonResponse({ error: { message: 'payload too large' } }, 400),
      status: 400,
      expectedCalls: 1,
    },
    {
      name: 'an empty 400 body',
      step: (): Response => textResponse('', 400),
      status: 400,
      expectedCalls: 1,
    },
    {
      name: 'a 500 whose message looks like a context rejection',
      step: (): Response =>
        jsonResponse(
          {
            error: { message: 'maximum context length exceeded', code: 'context_length_exceeded' },
          },
          500,
        ),
      status: 500,
      expectedCalls: LLM_MAX_ATTEMPTS,
    },
  ])('keeps $name as E_LLM_UPSTREAM', async ({ step, status, expectedCalls }) => {
    const steps = Array.from({ length: expectedCalls }, () => step);
    const { error, calls } = await failureOf(steps);

    expect(error.code).toBe('E_LLM_UPSTREAM');
    expect(calls).toHaveLength(expectedCalls);
    expect(error.message).toContain(`HTTP ${status}`);
    expect(error.message).not.toContain('context length');
    expect(error.message).not.toContain(PROMPT_SENTINEL);
  });
});

describe('postJson abort and timeout mapping', () => {
  it('maps this transport timeout to E_LLM_TIMEOUT, not a network error', async () => {
    const { fetchImpl } = hangingFetch();
    const { error, calls } = await failureWith(fetchImpl, { timeoutMs: 20 });

    expect(error.code).toBe('E_LLM_TIMEOUT');
    expect(calls).toHaveLength(1);
    expect(error.message).toContain('did not answer');
    expect(error.details).toEqual({ provider: LABEL });
    expect(error.message).not.toContain(PROMPT_SENTINEL);
  });

  it('rejects an already-aborted signal before the first fetch', async () => {
    const controller = new AbortController();
    controller.abort();
    const { error, calls } = await failureOf([], { signal: controller.signal });

    expect(error.code).toBe('E_LLM_UPSTREAM');
    expect(error.message).toContain('cancelled');
    expect(calls).toHaveLength(0);
  });

  it('keeps a caller cancel distinct from a timeout', async () => {
    const controller = new AbortController();
    const { fetchImpl } = hangingFetch(() => {
      controller.abort();
    });
    const { error, calls } = await failureWith(fetchImpl, {
      signal: controller.signal,
      timeoutMs: 60_000,
    });

    expect(error.code).toBe('E_LLM_UPSTREAM');
    expect(error.message).toContain('cancelled');
    expect(error.message).not.toContain('did not answer');
    expect(calls).toHaveLength(1);
  });

  it('ends a retry wait as soon as the caller aborts', async () => {
    const controller = new AbortController();
    const script = scriptedFetch([() => jsonResponse({ error: { message: 'slow down' } }, 429)]);
    const fetchImpl: FetchLike = async (url, init) => {
      const response = await script.fetchImpl(url, init);
      // Abort while the retry sleep is pending, not before it starts.
      setTimeout(() => controller.abort(), 10);
      return response;
    };
    const startedAt = Date.now();
    const { error, calls } = await failureWith(fetchImpl, {
      signal: controller.signal,
      retryDelaysMs: [60_000],
    });

    expect(error.code).toBe('E_LLM_UPSTREAM');
    expect(error.message).toContain('cancelled');
    expect(calls).toHaveLength(1);
    expect(Date.now() - startedAt).toBeLessThan(5_000);
  });

  it('does not start a retry after the signal aborts between attempts', async () => {
    // Abort from the first fetch, after its 429 response is returned.
    const controller = new AbortController();
    const script = scriptedFetch([() => jsonResponse({ error: { message: 'slow down' } }, 429)]);
    const fetchImpl: FetchLike = async (url, init) => {
      const response = await script.fetchImpl(url, init);
      controller.abort();
      return response;
    };
    const { error, calls } = await failureWith(fetchImpl, {
      signal: controller.signal,
      retryDelaysMs: [60_000],
    });

    expect(error.code).toBe('E_LLM_UPSTREAM');
    expect(error.message).toContain('cancelled');
    expect(calls).toHaveLength(1);
  });
});

describe('postJson status mapping is unchanged', () => {
  it.each([401, 403])('maps HTTP %i to E_LLM_AUTH on the first call', async (status) => {
    const { error, calls } = await failureOf([
      () => jsonResponse({ error: { message: 'invalid api key' } }, status),
    ]);

    expect(error.code).toBe('E_LLM_AUTH');
    expect(calls).toHaveLength(1);
    expect(error.message).not.toContain('invalid api key');
  });

  it('retries a 429 to the attempt limit, then reports E_LLM_UPSTREAM', async () => {
    const { error, calls } = await failureOf(
      Array.from(
        { length: LLM_MAX_ATTEMPTS },
        () => (): Response => jsonResponse({ error: { message: 'slow down' } }, 429),
      ),
    );

    expect(error.code).toBe('E_LLM_UPSTREAM');
    expect(calls).toHaveLength(LLM_MAX_ATTEMPTS);
    expect(error.message).toContain('429');
  });

  it('does not retry a 404', async () => {
    const { error, calls } = await failureOf([
      () => jsonResponse({ error: { message: 'not found' } }, 404),
    ]);

    expect(error.code).toBe('E_LLM_UPSTREAM');
    expect(calls).toHaveLength(1);
    expect(error.message).toContain('404');
  });
});
