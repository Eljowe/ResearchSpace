import { describe, expect, it } from 'vitest';
import recorded from '../../../fixtures/llm/anthropic/claude-3-recorded.json';
import {
  ANTHROPIC_MAX_OUTPUT_TOKENS,
  ANTHROPIC_MAX_TOKENS,
  ANTHROPIC_MESSAGES_URL,
  ANTHROPIC_VERSION,
  anthropicMaxTokens,
  createAnthropicProvider,
  type AnthropicOptions,
  type AnthropicRequestBody,
} from '../../../../src/services/llm/anthropic';
import type { FetchLike } from '../../../../src/services/llm/http';
import type { CompletionRequest } from '../../../../src/services/llm/provider';
import { LlmProviderError } from '../../../../src/services/llm/registry';

/** A fake credential; no test may echo it into a message or a result. */
const API_KEY = 'sk-ant-test-1234';

const request: CompletionRequest = {
  model: 'claude-sonnet-4-6',
  system: 'Summarise the section.',
  user: 'Section text.',
  maxOutputTokens: 100,
  temperature: 0,
};

/**
 * `CompletionRequest.maxOutputTokens` is required, but a hand-written caller may
 * still omit it; the assertion is checked by the adapter's runtime guard.
 */
function requestWithoutBudget(): CompletionRequest {
  return {
    model: request.model,
    system: request.system,
    user: request.user,
    temperature: request.temperature,
  } as CompletionRequest;
}

const message = {
  id: 'msg_test_0001',
  type: 'message',
  role: 'assistant',
  model: 'claude-sonnet-4-6',
  content: [{ type: 'text', text: 'hello from anthropic' }],
  stop_reason: 'end_turn',
  stop_sequence: null,
  usage: { input_tokens: 12, output_tokens: 5 },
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
  overrides: Partial<AnthropicOptions> = {},
): ReturnType<typeof createAnthropicProvider> {
  return createAnthropicProvider({
    model: 'claude-sonnet-4-6',
    apiKey: API_KEY,
    fetchImpl,
    retryDelaysMs: [0],
    ...overrides,
  });
}

/** The request body the provider wrote; parsed here to assert its exact shape. */
function bodyOf(call: FetchCall): AnthropicRequestBody {
  return JSON.parse(String(call.init.body)) as AnthropicRequestBody;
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

describe('createAnthropicProvider.complete', () => {
  it('posts the Messages body with both custom headers and maps text and usage', async () => {
    const script = scriptedFetch([() => jsonResponse(message)]);
    const provider = providerWith(script.fetchImpl);

    const result = await provider.complete(request);

    expect(script.calls).toHaveLength(1);
    const call = firstCall(script);
    expect(call.url).toBe(ANTHROPIC_MESSAGES_URL);
    expect(call.init.method).toBe('POST');

    const headers = new Headers(call.init.headers);
    expect(headers.get('x-api-key')).toBe(API_KEY);
    expect(headers.get('anthropic-version')).toBe(ANTHROPIC_VERSION);
    expect(headers.get('content-type')).toBe('application/json');
    expect(headers.get('Authorization')).toBeNull();

    const body = bodyOf(call);
    expect(Object.keys(body).sort()).toEqual(['max_tokens', 'messages', 'model', 'system']);
    expect(body.model).toBe('claude-sonnet-4-6');
    expect(body.max_tokens).toBe(request.maxOutputTokens);
    expect(body.messages).toEqual([{ role: 'user', content: 'Section text.' }]);
    expect(body.system).toBe('Summarise the section.');

    expect(result).toEqual({
      text: 'hello from anthropic',
      usage: { inputTokens: 12, outputTokens: 5 },
      finishReason: 'stop',
    });
    expect(JSON.stringify(result)).not.toContain(API_KEY);
  });

  it('falls back to the strict-JSON system line when a request has none', async () => {
    const script = scriptedFetch([() => jsonResponse(message)]);
    const provider = providerWith(script.fetchImpl);

    await provider.complete({ ...request, system: '   ' });

    const body = bodyOf(firstCall(script));
    expect(body.system).toContain('STRICT JSON');
  });

  it('retries a 429 once and succeeds on the second call', async () => {
    const script = scriptedFetch([
      () => jsonResponse({ type: 'error', error: { type: 'rate_limit_error' } }, 429),
      () => jsonResponse(message),
    ]);
    const provider = providerWith(script.fetchImpl);

    const result = await provider.complete(request);

    expect(script.calls).toHaveLength(2);
    expect(result.text).toBe('hello from anthropic');
    expect(result.usage).toEqual({ inputTokens: 12, outputTokens: 5 });
  });

  it('fails a 401 immediately with E_LLM_AUTH and a single call', async () => {
    const script = scriptedFetch([
      () => jsonResponse({ type: 'error', error: { type: 'authentication_error' } }, 401),
    ]);
    const provider = providerWith(script.fetchImpl);

    const error = expectProviderError(await rejectionOf(provider.complete(request)), 'E_LLM_AUTH');

    expect(script.calls).toHaveLength(1);
    expect(error.message).not.toContain(API_KEY);
    expect(error.message).not.toContain('authentication_error');
  });

  it.each([
    { name: 'the requested 12,000-token brief budget', maxOutputTokens: 12_000, expected: 12_000 },
    {
      name: 'a budget above the per-provider ceiling',
      maxOutputTokens: 64_000,
      expected: ANTHROPIC_MAX_OUTPUT_TOKENS,
    },
    { name: 'no budget at all', maxOutputTokens: undefined, expected: ANTHROPIC_MAX_TOKENS },
  ])('sends max_tokens = $expected for $name', async ({ maxOutputTokens, expected }) => {
    const script = scriptedFetch([() => jsonResponse(message)]);
    const provider = providerWith(script.fetchImpl);

    await provider.complete(
      maxOutputTokens === undefined ? requestWithoutBudget() : { ...request, maxOutputTokens },
    );

    expect(bodyOf(firstCall(script)).max_tokens).toBe(expected);
  });

  it('maps a context-length 400 to E_LLM_CONTEXT with safe details and no retry', async () => {
    const script = scriptedFetch([
      () =>
        jsonResponse(
          {
            type: 'error',
            error: {
              type: 'invalid_request_error',
              message: 'prompt is too long: 214285 tokens > 200000 maximum',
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
    expect(error.details).toEqual({
      provider: 'Anthropic',
      limitTokens: 200_000,
      promptTokens: 214_285,
    });
    expect(error.message).toContain('200000');
    expect(error.message).not.toContain('Section text.');
    expect(JSON.stringify(error)).not.toContain(API_KEY);
  });

  it.each([
    {
      name: 'a non-JSON body',
      step: (): Response => new Response('<html>anthropic exploded</html>'),
    },
    {
      name: 'JSON without a content block',
      step: (): Response => jsonResponse({ id: 'msg_empty', type: 'message' }),
    },
  ])('maps $name to E_LLM_UPSTREAM without payload text', async ({ step }) => {
    const script = scriptedFetch([step]);
    const provider = providerWith(script.fetchImpl);

    const error = expectProviderError(
      await rejectionOf(provider.complete(request)),
      'E_LLM_UPSTREAM',
    );

    expect(script.calls).toHaveLength(1);
    expect(error.message).not.toContain('anthropic exploded');
    expect(error.message).not.toContain('<html>');
    expect(error.message).not.toContain('msg_empty');
  });

  it('rejects a missing API key with E_LLM_AUTH before any fetch', async () => {
    const script = scriptedFetch([]);
    const provider = providerWith(script.fetchImpl, { apiKey: '   ' });

    const error = expectProviderError(await rejectionOf(provider.complete(request)), 'E_LLM_AUTH');

    expect(error.message).toContain('No API key');
    expect(script.calls).toHaveLength(0);
  });
});

describe('anthropicMaxTokens', () => {
  it.each([
    { name: 'a 12,000-token brief budget', requested: 12_000, expected: 12_000 },
    {
      name: 'a budget above the ceiling',
      requested: 64_000,
      expected: ANTHROPIC_MAX_OUTPUT_TOKENS,
    },
    { name: 'a zero budget', requested: 0, expected: 1 },
    { name: 'an absent budget', requested: undefined, expected: ANTHROPIC_MAX_TOKENS },
    { name: 'a NaN budget', requested: Number.NaN, expected: ANTHROPIC_MAX_TOKENS },
    {
      name: 'an infinite budget',
      requested: Number.POSITIVE_INFINITY,
      expected: ANTHROPIC_MAX_TOKENS,
    },
  ])('maps $name to $expected tokens', ({ requested, expected }) => {
    expect(anthropicMaxTokens(requested)).toBe(expected);
  });

  it('keeps the ceiling above the brief pipeline default', () => {
    expect(ANTHROPIC_MAX_OUTPUT_TOKENS).toBeGreaterThan(12_000);
  });
});

describe('recorded Anthropic exchange (synthetic until a live capture lands)', () => {
  const [exchange] = recorded.exchanges;
  if (exchange === undefined) throw new Error('the recorded fixture has no exchange');

  it('replays the recorded response through the injected fetch', async () => {
    const script = scriptedFetch([
      () => new Response(exchange.responseText, { status: exchange.status }),
    ]);
    const provider = providerWith(script.fetchImpl, { model: recorded.model });

    const result = await provider.complete({
      model: recorded.model,
      system: exchange.request.system,
      user: exchange.request.messages[0]?.content ?? '',
      maxOutputTokens: ANTHROPIC_MAX_TOKENS,
      temperature: 0,
    });

    expect(result.text).toBe(exchange.text);
    expect(result.usage).toEqual({ inputTokens: 1200, outputTokens: 240 });
    expect(result.finishReason).toBe('stop');

    const body = bodyOf(firstCall(script));
    expect(body.model).toBe(recorded.model);
    expect(body.messages[0]?.role).toBe('user');
    expect(JSON.stringify(body)).not.toContain(API_KEY);
  });

  it('declares the documented Anthropic response shape and stores no credentials', () => {
    expect(recorded.provider).toBe('anthropic');
    expect(recorded.note).toContain('SYNTHETIC');
    expect(Object.keys(exchange.request).sort()).toEqual([
      'max_tokens',
      'messages',
      'model',
      'system',
    ]);

    const response: unknown = JSON.parse(exchange.responseText);
    if (typeof response !== 'object' || response === null) {
      throw new Error('the recorded response is not an object');
    }
    const shaped = response as {
      content?: { type?: unknown; text?: unknown }[];
      usage?: { input_tokens?: unknown; output_tokens?: unknown };
    };
    expect(shaped.content?.[0]?.type).toBe('text');
    expect(shaped.content?.[0]?.text).toBe(exchange.text);
    expect(shaped.usage?.input_tokens).toBe(1200);
    expect(shaped.usage?.output_tokens).toBe(240);
    expect(exchange.status).toBe(200);

    const serialized = JSON.stringify(recorded);
    expect(serialized).not.toContain('x-api-key');
    expect(serialized).not.toContain('sk-ant-');
  });
});
