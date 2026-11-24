import { describe, expect, it } from 'vitest';
import recorded from '../../../fixtures/llm/opencode/gpt-6-luna-E01.json';
import {
  OPENAI_COMPATIBLE_MAX_OUTPUT_TOKENS,
  OPENAI_COMPATIBLE_MAX_TOKENS,
  OPENAI_COMPATIBLE_MIN_OUTPUT_TOKENS,
  createOpenAiCompatibleProvider,
  outputTokenBudget,
  type FetchLike,
  type OpenAiChatRequestBody,
  type OpenAiCompatibleOptions,
  type OpenAiExchange,
} from '../../../../src/services/llm/openai-compatible';
import type { CompletionRequest } from '../../../../src/services/llm/provider';
import { LlmProviderError } from '../../../../src/services/llm/registry';

const BASE_URL = 'https://gateway.example/v1/';
/** A fake credential; no test may echo it into a message or an exchange. */
const API_KEY = 'sk-test-opencode-1234';

const request: CompletionRequest = {
  model: 'glm-5.3',
  system: 'Summarise the section.',
  user: 'Section text.',
  maxOutputTokens: 4000,
  temperature: 0,
};

const completion = {
  id: 'chatcmpl-test',
  object: 'chat.completion',
  choices: [
    {
      index: 0,
      message: { role: 'assistant', content: 'hello from the gateway' },
      finish_reason: 'stop',
    },
  ],
  usage: { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17 },
};

interface FetchCall {
  url: string;
  init: RequestInit;
}

interface ScriptedFetch {
  fetchImpl: FetchLike;
  calls: FetchCall[];
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  });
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

function providerWith(
  fetchImpl: FetchLike,
  overrides: Partial<OpenAiCompatibleOptions> = {},
): ReturnType<typeof createOpenAiCompatibleProvider> {
  return createOpenAiCompatibleProvider({
    id: 'opencode',
    label: 'OpenCode Go',
    baseUrl: BASE_URL,
    model: 'glm-5.3',
    apiKey: API_KEY,
    fetchImpl,
    retryDelaysMs: [0],
    ...overrides,
  });
}

/** The request body the provider wrote; parsed here to assert its exact shape. */
function bodyOf(call: FetchCall): OpenAiChatRequestBody {
  return JSON.parse(String(call.init.body)) as OpenAiChatRequestBody;
}

function firstCall(script: ScriptedFetch): FetchCall {
  const [call] = script.calls;
  if (call === undefined) throw new Error('expected at least one fetch call');
  return call;
}

async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('expected the provider call to fail');
}

function expectProviderError(error: unknown, code: LlmProviderError['code']): LlmProviderError {
  expect(error).toBeInstanceOf(LlmProviderError);
  if (!(error instanceof LlmProviderError)) throw new Error('expected an LlmProviderError');
  expect(error.code).toBe(code);
  return error;
}

describe('createOpenAiCompatibleProvider.complete', () => {
  it('posts the chat-completions body with a bearer header and parses text and usage', async () => {
    const script = scriptedFetch([() => jsonResponse(completion)]);
    const provider = providerWith(script.fetchImpl);

    const result = await provider.complete(request);

    expect(script.calls).toHaveLength(1);
    const call = firstCall(script);
    expect(call.url).toBe('https://gateway.example/v1/chat/completions');
    expect(call.init.method).toBe('POST');

    const headers = new Headers(call.init.headers);
    expect(headers.get('Authorization')).toBe(`Bearer ${API_KEY}`);
    expect(headers.get('Content-Type')).toBe('application/json');

    const body = bodyOf(call);
    expect(Object.keys(body).sort()).toEqual(['max_completion_tokens', 'messages', 'model']);
    expect(body.model).toBe('glm-5.3');
    expect(body.messages).toEqual([
      { role: 'system', content: 'Summarise the section.' },
      { role: 'user', content: 'Section text.' },
    ]);
    expect(body.max_completion_tokens).toBe(4000);

    expect(result).toEqual({
      text: 'hello from the gateway',
      usage: { inputTokens: 12, outputTokens: 5 },
      finishReason: 'stop',
    });
    expect(JSON.stringify(result)).not.toContain(API_KEY);
  });

  it('retries a 429 once and succeeds on the second call', async () => {
    const script = scriptedFetch([
      () => jsonResponse({ error: { message: 'rate limited' } }, 429),
      () => jsonResponse(completion),
    ]);
    const provider = providerWith(script.fetchImpl, { retryDelaysMs: [0] });

    const result = await provider.complete(request);

    expect(script.calls).toHaveLength(2);
    expect(result.text).toBe('hello from the gateway');
    expect(result.usage).toEqual({ inputTokens: 12, outputTokens: 5 });
  });

  it('fails a 401 immediately with E_LLM_AUTH and a single call', async () => {
    const script = scriptedFetch([
      () => jsonResponse({ error: { message: 'invalid api key' } }, 401),
    ]);
    const provider = providerWith(script.fetchImpl);

    const error = expectProviderError(await rejectionOf(provider.complete(request)), 'E_LLM_AUTH');

    expect(script.calls).toHaveLength(1);
    expect(error.message).not.toContain(API_KEY);
    expect(error.message).not.toContain('invalid api key');
  });

  it.each([
    {
      name: 'a non-JSON body',
      step: (): Response => new Response('<html>gateway exploded</html>'),
    },
    { name: 'JSON without choices', step: (): Response => jsonResponse({ id: 'chatcmpl-empty' }) },
  ])('maps $name to E_LLM_UPSTREAM without payload text', async ({ step }) => {
    const script = scriptedFetch([step]);
    const provider = providerWith(script.fetchImpl);

    const error = expectProviderError(
      await rejectionOf(provider.complete(request)),
      'E_LLM_UPSTREAM',
    );

    expect(script.calls).toHaveLength(1);
    expect(error.message).not.toContain('gateway exploded');
    expect(error.message).not.toContain('<html>');
    expect(error.message).not.toContain('chatcmpl-empty');
  });

  it('maps a context-length 400 to E_LLM_CONTEXT with safe details and no retry', async () => {
    const script = scriptedFetch([
      () =>
        jsonResponse(
          {
            error: {
              message:
                "This model's maximum context length is 128000 tokens. However, your messages resulted in 131072 tokens.",
              type: 'invalid_request_error',
              code: 'context_length_exceeded',
            },
          },
          400,
        ),
    ]);
    const provider = providerWith(script.fetchImpl);

    const error = expectProviderError(
      await rejectionOf(provider.complete(request)),
      'E_LLM_CONTEXT',
    );

    expect(script.calls).toHaveLength(1);
    expect(error.details).toEqual({ provider: 'OpenCode Go' });
    expect(error.message).not.toContain('Section text.');
    expect(JSON.stringify(error)).not.toContain(API_KEY);
  });

  it.each([
    {
      name: 'a 500 whose message mentions the context length',
      status: 500,
      body: {
        error: { message: 'maximum context length exceeded', code: 'context_length_exceeded' },
      },
      expectedCalls: 3,
    },
    {
      name: 'a 400 with an unrelated message',
      status: 400,
      body: { error: { message: 'bad request' } },
      expectedCalls: 1,
    },
  ])('keeps $name as E_LLM_UPSTREAM', async ({ status, body, expectedCalls }) => {
    const steps = Array.from(
      { length: expectedCalls },
      () => (): Response => jsonResponse(body, status),
    );
    const script = scriptedFetch(steps);
    const provider = providerWith(script.fetchImpl);

    const error = expectProviderError(
      await rejectionOf(provider.complete(request)),
      'E_LLM_UPSTREAM',
    );

    // The 500 is retried to the attempt limit; the 400 is not.
    expect(script.calls).toHaveLength(expectedCalls);
    expect(error.message).not.toContain('context length');
  });

  it('rejects an http base URL with E_VALIDATION before any fetch', async () => {
    const script = scriptedFetch([]);
    const provider = providerWith(script.fetchImpl, { baseUrl: 'http://gateway.example/v1' });

    const error = expectProviderError(
      await rejectionOf(provider.complete(request)),
      'E_VALIDATION',
    );

    expect(error.message).toContain('https://');
    expect(script.calls).toHaveLength(0);
  });

  it('rejects an empty API key with E_LLM_AUTH before any fetch', async () => {
    const script = scriptedFetch([]);
    const provider = providerWith(script.fetchImpl, { apiKey: '   ' });

    const error = expectProviderError(await rejectionOf(provider.complete(request)), 'E_LLM_AUTH');

    expect(error.message).toContain('No API key');
    expect(script.calls).toHaveLength(0);
  });

  it('reports the request and response to onExchange without credentials', async () => {
    const script = scriptedFetch([() => jsonResponse(completion)]);
    const exchanges: OpenAiExchange[] = [];
    const provider = providerWith(script.fetchImpl, {
      onExchange: (exchange) => {
        exchanges.push(exchange);
      },
    });

    await provider.complete(request);

    expect(exchanges).toHaveLength(1);
    const [exchange] = exchanges;
    if (exchange === undefined) throw new Error('expected one recorded exchange');
    expect(exchange.status).toBe(200);
    expect(exchange.text).toBe('hello from the gateway');
    expect(exchange.request.model).toBe('glm-5.3');
    expect(exchange.request.messages).toHaveLength(2);
    expect(JSON.stringify(exchange.responseText)).toContain('chatcmpl-test');

    const serialized = JSON.stringify(exchanges);
    expect(serialized).not.toContain(API_KEY);
    expect(serialized).not.toContain('Authorization');
    expect(serialized).not.toContain('Bearer');
  });

  it('omits temperature unless the provider is configured with one', async () => {
    const plainScript = scriptedFetch([() => jsonResponse(completion)]);
    await providerWith(plainScript.fetchImpl).complete(request);

    const plain = bodyOf(firstCall(plainScript));
    expect('temperature' in plain).toBe(false);

    const warmScript = scriptedFetch([() => jsonResponse(completion)]);
    await providerWith(warmScript.fetchImpl, { temperature: 0.2 }).complete(request);

    const warm = bodyOf(firstCall(warmScript));
    expect(warm.temperature).toBe(0.2);
  });
});

describe('outputTokenBudget', () => {
  it.each([
    { name: 'a 4000-token budget', requested: 4000, expected: 4000 },
    { name: 'a 12000-token brief budget', requested: 12_000, expected: 12_000 },
    { name: 'a 100-token budget', requested: 100, expected: OPENAI_COMPATIBLE_MIN_OUTPUT_TOKENS },
    {
      name: 'a 64000-token budget',
      requested: 64_000,
      expected: OPENAI_COMPATIBLE_MAX_OUTPUT_TOKENS,
    },
    {
      name: 'an absent budget',
      requested: undefined,
      expected: OPENAI_COMPATIBLE_MAX_TOKENS,
    },
    {
      name: 'a NaN budget',
      requested: Number.NaN,
      expected: OPENAI_COMPATIBLE_MAX_TOKENS,
    },
    {
      name: 'an infinite budget',
      requested: Number.POSITIVE_INFINITY,
      expected: OPENAI_COMPATIBLE_MAX_TOKENS,
    },
  ])('maps $name to $expected tokens', ({ requested, expected }) => {
    expect(outputTokenBudget(requested)).toBe(expected);
  });

  it.each([
    { requested: 4000, expected: 4000 },
    { requested: 12_000, expected: 12_000 },
    { requested: 100, expected: OPENAI_COMPATIBLE_MIN_OUTPUT_TOKENS },
    { requested: 64_000, expected: OPENAI_COMPATIBLE_MAX_OUTPUT_TOKENS },
    { requested: Number.NaN, expected: OPENAI_COMPATIBLE_MAX_TOKENS },
  ])(
    'sends $expected as max_completion_tokens for a $requested request',
    async ({ requested, expected }) => {
      const script = scriptedFetch([() => jsonResponse(completion)]);
      const provider = providerWith(script.fetchImpl);

      await provider.complete({ ...request, maxOutputTokens: requested });

      expect(bodyOf(firstCall(script)).max_completion_tokens).toBe(expected);
    },
  );
});

describe('recorded OpenCode Go exchange (gpt-6-luna)', () => {
  const [exchange] = recorded.exchanges;
  if (exchange === undefined) throw new Error('the recorded fixture has no exchange');

  it('replays the recorded response through the injected fetch', async () => {
    const script = scriptedFetch([
      () => new Response(exchange.responseText, { status: exchange.status }),
    ]);
    const provider = providerWith(script.fetchImpl, { model: recorded.model });

    const result = await provider.complete({
      model: recorded.model,
      system: 'system prompt',
      user: 'user prompt',
      maxOutputTokens: OPENAI_COMPATIBLE_MAX_TOKENS,
      temperature: 0,
    });

    expect(result.text).toBe(exchange.text);
    expect(result.usage).toEqual({ inputTokens: 2519, outputTokens: 3720 });
    expect(result.finishReason).toBe('stop');

    const body = bodyOf(firstCall(script));
    expect(body.model).toBe('gpt-6-luna');
    expect('temperature' in body).toBe(false);
    expect(JSON.stringify(body)).not.toContain(API_KEY);
  });

  it('recorded a request this provider still produces, with no credentials', () => {
    expect(recorded.provider).toBe('opencode');
    expect(Object.keys(exchange.request).sort()).toEqual([
      'max_completion_tokens',
      'messages',
      'model',
    ]);
    expect(exchange.request.model).toBe(recorded.model);
    expect(exchange.request.messages[0]?.role).toBe('system');
    expect(exchange.status).toBe(200);

    const serialized = JSON.stringify(recorded);
    expect(serialized).not.toContain('Authorization');
    expect(serialized.toLowerCase()).not.toContain('bearer');
    expect(serialized).not.toContain('sk-');
  });
});
