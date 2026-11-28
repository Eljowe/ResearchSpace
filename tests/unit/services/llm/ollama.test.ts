import { describe, expect, it } from 'vitest';
import type { LocalLlmCompletePayload, LocalLlmOutcome } from '../../../../src/services/contracts';
import { LlmProviderError } from '../../../../src/services/llm/errors';
import {
  OLLAMA_PROMPT_BUDGET,
  createOllamaProvider,
  type LocalLlmPort,
} from '../../../../src/services/llm/ollama';
import type { CompletionRequest } from '../../../../src/services/llm/provider';

/** A request whose `model` deliberately differs from the instance's model. */
const request: CompletionRequest = {
  model: 'ollama',
  system: 'sys',
  user: 'user',
  maxOutputTokens: 1000,
  temperature: 0,
};

interface ScriptedPort {
  port: LocalLlmPort;
  calls: LocalLlmCompletePayload[];
}

/** A port that returns one scripted outcome and records every payload. */
function scriptedPort(outcome: LocalLlmOutcome): ScriptedPort {
  const calls: LocalLlmCompletePayload[] = [];
  const port: LocalLlmPort = {
    status: async () => ({
      running: true,
      models: ['qwen3:4b'],
      endpoint: 'http://127.0.0.1:11434',
    }),
    complete: async (input) => {
      calls.push(input);
      return outcome;
    },
  };
  return { port, calls };
}

type LocalLlmOkOutcome = Extract<LocalLlmOutcome, { status: 'ok' }>;

function okOutcome(): LocalLlmOkOutcome {
  return {
    status: 'ok',
    text: '{"tldr":"a brief"}',
    usage: { inputTokens: 12, outputTokens: 7 },
    finishReason: 'stop',
  };
}

describe('createOllamaProvider', () => {
  it.each([
    ['stop', 'stop'],
    ['length', 'length'],
    ['other', 'error'],
  ] as const)('maps an ok outcome with finishReason %s to %s', async (reported, mapped) => {
    const { port } = scriptedPort({ ...okOutcome(), finishReason: reported });
    const provider = createOllamaProvider({ model: 'qwen3:4b', port });

    const result = await provider.complete(request);

    expect(result).toEqual({
      text: '{"tldr":"a brief"}',
      usage: { inputTokens: 12, outputTokens: 7 },
      finishReason: mapped,
    });
  });

  it('sends the instance model, the brief prompt and temperature 0', async () => {
    const { port, calls } = scriptedPort(okOutcome());
    const provider = createOllamaProvider({ model: 'qwen3:4b', port });

    await provider.complete(request);

    expect(calls).toEqual([
      {
        model: 'qwen3:4b',
        system: 'sys',
        user: 'user',
        maxOutputTokens: 1000,
        temperature: 0,
        numCtx: 8192,
      },
    ]);
  });

  it('sends a requested model, so regeneration uses the stored brief model', async () => {
    const { port, calls } = scriptedPort(okOutcome());
    const provider = createOllamaProvider({ model: 'qwen3:4b', port });

    await provider.complete({ ...request, model: 'qwen3:8b' });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.model).toBe('qwen3:8b');
  });

  it.each(['notRunning', 'modelMissing', 'unsupported'] as const)(
    'maps unavailable/%s to E_LLM_UPSTREAM with the command message',
    async (reason) => {
      const message = `The local server answered ${reason}.`;
      const { port } = scriptedPort({
        status: 'unavailable',
        reason,
        message,
        model: 'qwen3:4b',
      });
      const provider = createOllamaProvider({ model: 'qwen3:4b', port });

      const promise = provider.complete(request);
      await expect(promise).rejects.toBeInstanceOf(LlmProviderError);
      await expect(promise).rejects.toMatchObject({ code: 'E_LLM_UPSTREAM', message });
    },
  );

  it.each([
    ['timeout', 'E_LLM_TIMEOUT'],
    ['upstream', 'E_LLM_UPSTREAM'],
  ] as const)('maps failed/%s to %s with the command message', async (reason, code) => {
    const message = `The local request failed: ${reason}.`;
    const { port } = scriptedPort({ status: 'failed', reason, message });
    const provider = createOllamaProvider({ model: 'qwen3:4b', port });

    const promise = provider.complete(request);
    await expect(promise).rejects.toBeInstanceOf(LlmProviderError);
    await expect(promise).rejects.toMatchObject({ code, message });
  });

  it('rejects a configured model tag with a space before the port is called', async () => {
    const { port, calls } = scriptedPort(okOutcome());
    const provider = createOllamaProvider({ model: 'bad model', port });

    const promise = provider.complete(request);
    await expect(promise).rejects.toBeInstanceOf(LlmProviderError);
    await expect(promise).rejects.toMatchObject({ code: 'E_VALIDATION' });
    expect(calls).toHaveLength(0);
  });

  it('rejects zero output tokens before the port is called', async () => {
    const { port, calls } = scriptedPort(okOutcome());
    const provider = createOllamaProvider({ model: 'qwen3:4b', port });

    const promise = provider.complete({ ...request, maxOutputTokens: 0 });
    await expect(promise).rejects.toBeInstanceOf(LlmProviderError);
    await expect(promise).rejects.toMatchObject({ code: 'E_VALIDATION' });
    expect(calls).toHaveLength(0);
  });

  it('rejects as soon as the caller aborts instead of waiting for the command', async () => {
    const controller = new AbortController();
    const port: LocalLlmPort = {
      status: async () => ({
        running: true,
        models: ['qwen3:4b'],
        endpoint: 'http://127.0.0.1:11434',
      }),
      // The loopback command has no cancellation channel and never settles here.
      complete: () => new Promise<LocalLlmOutcome>(() => {}),
    };
    const provider = createOllamaProvider({ model: 'qwen3:4b', port });

    const settled = provider.complete({ ...request, signal: controller.signal }).then(
      () => new Error('expected the call to reject'),
      (error: unknown) => error,
    );
    controller.abort();

    const error = await settled;
    expect(error).toBeInstanceOf(LlmProviderError);
    if (!(error instanceof LlmProviderError)) return;
    expect(error.code).toBe('E_LLM_UPSTREAM');
    expect(error.message).toContain('cancelled');
  });

  it('rejects an already-aborted signal before the port is called', async () => {
    const controller = new AbortController();
    controller.abort();
    const { port, calls } = scriptedPort(okOutcome());
    const provider = createOllamaProvider({ model: 'qwen3:4b', port });

    const promise = provider.complete({ ...request, signal: controller.signal });
    await expect(promise).rejects.toBeInstanceOf(LlmProviderError);
    await expect(promise).rejects.toMatchObject({
      code: 'E_LLM_UPSTREAM',
      message: 'The provider request was cancelled.',
    });
    expect(calls).toHaveLength(0);
  });

  it('exposes the prompt budget an 8k local context can take', () => {
    const { port } = scriptedPort(okOutcome());
    const provider = createOllamaProvider({ model: 'qwen3:4b', port });

    expect(provider.promptBudget).toEqual({
      sectionCharBudget: 2000,
      maxOutputTokens: 2500,
      contextTokens: 8_192,
    });
    expect(provider.promptBudget).toBe(OLLAMA_PROMPT_BUDGET);
  });

  it('selects the local prompt profile', () => {
    const { port } = scriptedPort(okOutcome());

    expect(createOllamaProvider({ model: 'qwen3:4b', port }).promptProfile).toBe('local');
  });
});
