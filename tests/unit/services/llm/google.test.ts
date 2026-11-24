import { describe, expect, it } from 'vitest';
import recorded from '../../../fixtures/llm/google/gemini-2.5-flash-E01.json';
import {
  GOOGLE_CHAT_COMPLETIONS_URL,
  GOOGLE_COMPAT_BASE_URL,
  GOOGLE_LABEL,
  createGoogleProvider,
  type GoogleProviderOptions,
} from '../../../../src/services/llm/google';
import type { FetchLike } from '../../../../src/services/llm/http';
import {
  OPENAI_COMPATIBLE_MAX_TOKENS,
  type OpenAiChatRequestBody,
} from '../../../../src/services/llm/openai-compatible';
import type { CompletionRequest } from '../../../../src/services/llm/provider';
import { LlmProviderError } from '../../../../src/services/llm/registry';

/** A fake credential; no test may echo it into a message or a result. */
const API_KEY = 'google-test-key-1234';

const request: CompletionRequest = {
  model: 'gemini-2.5-flash',
  system: 'Summarise the section.',
  user: 'Section text.',
  maxOutputTokens: OPENAI_COMPATIBLE_MAX_TOKENS,
  temperature: 0,
};

const completion = {
  id: 'chatcmpl-test',
  object: 'chat.completion',
  model: 'gemini-2.5-flash',
  choices: [
    {
      index: 0,
      message: { role: 'assistant', content: 'hello from gemini' },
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
  overrides: Partial<GoogleProviderOptions> = {},
): ReturnType<typeof createGoogleProvider> {
  return createGoogleProvider({
    model: 'gemini-2.5-flash',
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

describe('createGoogleProvider.complete', () => {
  it('posts to the Google compat endpoint with a bearer header and maps text and usage', async () => {
    const script = scriptedFetch([() => jsonResponse(completion)]);
    const provider = providerWith(script.fetchImpl);

    const result = await provider.complete(request);

    expect(script.calls).toHaveLength(1);
    const call = firstCall(script);
    expect(call.url).toBe(
      'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
    );
    expect(call.url).toBe(GOOGLE_CHAT_COMPLETIONS_URL);
    expect(GOOGLE_COMPAT_BASE_URL).toBe('https://generativelanguage.googleapis.com/v1beta/openai');
    expect(call.init.method).toBe('POST');

    const headers = new Headers(call.init.headers);
    expect(headers.get('Authorization')).toBe(`Bearer ${API_KEY}`);
    expect(headers.get('Content-Type')).toBe('application/json');

    const body = bodyOf(call);
    expect(Object.keys(body).sort()).toEqual(['max_completion_tokens', 'messages', 'model']);
    expect(body.model).toBe('gemini-2.5-flash');
    expect(body.messages).toEqual([
      { role: 'system', content: 'Summarise the section.' },
      { role: 'user', content: 'Section text.' },
    ]);
    expect(body.max_completion_tokens).toBe(OPENAI_COMPATIBLE_MAX_TOKENS);
    expect('temperature' in body).toBe(false);

    expect(result).toEqual({
      text: 'hello from gemini',
      usage: { inputTokens: 12, outputTokens: 5 },
      finishReason: 'stop',
    });
    expect(provider.id).toBe('google');
    expect(provider.label).toBe(GOOGLE_LABEL);
    expect(JSON.stringify(result)).not.toContain(API_KEY);
  });

  it('retries a 429 once and succeeds on the second call', async () => {
    const script = scriptedFetch([
      () => jsonResponse({ error: { status: 'RESOURCE_EXHAUSTED' } }, 429),
      () => jsonResponse(completion),
    ]);
    const provider = providerWith(script.fetchImpl);

    const result = await provider.complete(request);

    expect(script.calls).toHaveLength(2);
    expect(result.text).toBe('hello from gemini');
    expect(result.usage).toEqual({ inputTokens: 12, outputTokens: 5 });
  });

  it('fails a 401 immediately with E_LLM_AUTH and a single call', async () => {
    const script = scriptedFetch([
      () => jsonResponse({ error: { status: 'UNAUTHENTICATED' } }, 401),
    ]);
    const provider = providerWith(script.fetchImpl);

    const error = expectProviderError(await rejectionOf(provider.complete(request)), 'E_LLM_AUTH');

    expect(script.calls).toHaveLength(1);
    expect(error.message).not.toContain(API_KEY);
    expect(error.message).not.toContain('UNAUTHENTICATED');
  });

  it('maps a context-length 400 to E_LLM_CONTEXT with safe details and no retry', async () => {
    const script = scriptedFetch([
      () =>
        jsonResponse(
          {
            error: {
              code: 400,
              message:
                "This model's maximum context length is 1048576 tokens. However, your messages resulted in 1100000 tokens.",
              status: 'INVALID_ARGUMENT',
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
    expect(error.details).toEqual({ provider: GOOGLE_LABEL });
    expect(error.message).not.toContain('Section text.');
    expect(JSON.stringify(error)).not.toContain(API_KEY);
  });

  it('rejects a missing API key with E_LLM_AUTH before any fetch', async () => {
    const script = scriptedFetch([]);
    const provider = providerWith(script.fetchImpl, { apiKey: '   ' });

    const error = expectProviderError(await rejectionOf(provider.complete(request)), 'E_LLM_AUTH');

    expect(error.message).toContain('No API key');
    expect(script.calls).toHaveLength(0);
  });
});

describe('recorded Google exchange (synthetic until a live capture lands)', () => {
  const [exchange] = recorded.exchanges;
  if (exchange === undefined) throw new Error('the recorded fixture has no exchange');

  it('replays the recorded response through the injected fetch', async () => {
    const script = scriptedFetch([
      () => new Response(exchange.responseText, { status: exchange.status }),
    ]);
    const provider = providerWith(script.fetchImpl, { model: recorded.model });

    const result = await provider.complete({
      model: recorded.model,
      system: exchange.request.messages[0]?.content ?? '',
      user: exchange.request.messages[1]?.content ?? '',
      maxOutputTokens: OPENAI_COMPATIBLE_MAX_TOKENS,
      temperature: 0,
    });

    expect(result.text).toBe(exchange.text);
    expect(result.usage).toEqual({ inputTokens: 900, outputTokens: 210 });
    expect(result.finishReason).toBe('stop');

    const body = bodyOf(firstCall(script));
    expect(body.model).toBe(recorded.model);
    expect(body.max_completion_tokens).toBe(OPENAI_COMPATIBLE_MAX_TOKENS);
    expect('temperature' in body).toBe(false);
    expect(JSON.stringify(body)).not.toContain(API_KEY);
  });

  it('declares the documented compat response shape and stores no credentials', () => {
    expect(recorded.provider).toBe('google');
    expect(recorded.note).toContain('SYNTHETIC');
    expect(Object.keys(exchange.request).sort()).toEqual([
      'max_completion_tokens',
      'messages',
      'model',
    ]);
    expect(exchange.request.model).toBe(recorded.model);
    expect(exchange.status).toBe(200);

    const response: unknown = JSON.parse(exchange.responseText);
    if (typeof response !== 'object' || response === null) {
      throw new Error('the recorded response is not an object');
    }
    const shaped = response as {
      choices?: { message?: { content?: unknown } }[];
      usage?: { prompt_tokens?: unknown; completion_tokens?: unknown };
    };
    expect(shaped.choices?.[0]?.message?.content).toBe(exchange.text);
    expect(shaped.usage?.prompt_tokens).toBe(900);
    expect(shaped.usage?.completion_tokens).toBe(210);

    const serialized = JSON.stringify(recorded);
    expect(serialized).not.toContain('Authorization');
    expect(serialized.toLowerCase()).not.toContain('bearer');
    expect(serialized).not.toContain('google-test-key');
  });
});
