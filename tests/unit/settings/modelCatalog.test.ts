/**
 * Top-bar model menu catalog (`features/settings/modelCatalog`).
 *
 * The menu may only offer what this machine can run: installed local tags, the
 * models of providers with a stored key (OpenCode Go only with a base URL), and
 * Mock. These tables pin the group order, the per-model notes, and the rule
 * that the current pair stays visible when it is no longer available.
 */

import { describe, expect, it } from 'vitest';
import {
  catalogEntryCount,
  modelCatalog,
  priceNoteFor,
  type CatalogGroup,
  type CatalogInput,
} from '../../../src/features/settings/modelCatalog';

function catalog(overrides: Partial<CatalogInput> = {}): CatalogGroup[] {
  return modelCatalog({
    keyed: [],
    localModels: [],
    localConfigured: false,
    opencodeBaseUrl: '',
    current: { provider: 'mock', model: 'mock' },
    ...overrides,
  });
}

function group(groups: readonly CatalogGroup[], label: string): CatalogGroup {
  const found = groups.find((candidate) => candidate.label === label);
  if (found === undefined) {
    throw new Error(`missing group: ${label} in ${groups.map((g) => g.label).join(', ')}`);
  }
  return found;
}

describe('modelCatalog', () => {
  it('orders hosted groups by registry order and notes each model', () => {
    const groups = catalog({ keyed: ['anthropic', 'openai'] });

    expect(groups.map((candidate) => candidate.label)).toEqual([
      'Anthropic',
      'OpenAI',
      'Mock (offline fixtures)',
    ]);
    expect(group(groups, 'Anthropic').entries).toEqual([
      {
        provider: 'anthropic',
        model: 'claude-sonnet-4-6',
        label: 'claude-sonnet-4-6',
        note: '$3 / $15 per 1M',
        current: false,
      },
      {
        provider: 'anthropic',
        model: 'claude-haiku-4-5',
        label: 'claude-haiku-4-5',
        note: '$0.80 / $4 per 1M',
        current: false,
      },
    ]);
    expect(group(groups, 'OpenAI').entries).toEqual([
      {
        provider: 'openai',
        model: 'gpt-6-luna',
        label: 'gpt-6-luna',
        note: '$0.10 / $0.50 per 1M',
        current: false,
      },
      {
        provider: 'openai',
        model: 'gpt-5.6-luna',
        label: 'gpt-5.6-luna',
        note: '$0.20 / $1.20 per 1M',
        current: false,
      },
      {
        provider: 'openai',
        model: 'gpt-6.1-terra',
        label: 'gpt-6.1-terra',
        note: '$1 / $5 per 1M',
        current: false,
      },
    ]);
    expect(group(groups, 'Mock (offline fixtures)').entries).toEqual([
      { provider: 'mock', model: 'mock', label: 'mock', note: 'offline', current: true },
    ]);
  });

  it('offers only Mock when nothing else is usable', () => {
    const groups = catalog({ localConfigured: false });

    expect(groups.map((candidate) => candidate.label)).toEqual(['Mock (offline fixtures)']);
    expect(catalogEntryCount(groups)).toBe(1);
    expect(group(groups, 'Mock (offline fixtures)').entries[0]?.current).toBe(true);
  });

  it('offers the registry default as a not-installed Local entry when Local is configured without tags', () => {
    const groups = catalog({ localConfigured: true });

    expect(groups.map((candidate) => candidate.label)).toEqual([
      'Local (Ollama)',
      'Mock (offline fixtures)',
    ]);
    expect(group(groups, 'Local (Ollama)').entries).toEqual([
      {
        provider: 'ollama',
        model: 'qwen3:4b',
        label: 'qwen3:4b',
        note: 'not installed',
        current: false,
      },
    ]);
    expect(groups.at(-1)?.label).toBe('Mock (offline fixtures)');
  });

  it('does not duplicate the default when Local is configured with installed tags', () => {
    const groups = catalog({
      localConfigured: true,
      localModels: ['qwen3:4b', 'qwen3:8b'],
    });

    expect(groups.map((candidate) => candidate.label)).toEqual([
      'Local (Ollama)',
      'Mock (offline fixtures)',
    ]);
    const entries = group(groups, 'Local (Ollama)').entries;
    expect(entries.map((entry) => entry.model)).toEqual(['qwen3:4b', 'qwen3:8b']);
    expect(entries.map((entry) => entry.note)).toEqual(['installed', 'installed']);
  });

  it('ignores the Local flag when the server lists installed tags', () => {
    const groups = catalog({ localConfigured: false, localModels: ['gemma3:4b'] });

    expect(groups.map((candidate) => candidate.label)).toEqual([
      'Local (Ollama)',
      'Mock (offline fixtures)',
    ]);
    expect(group(groups, 'Local (Ollama)').entries).toEqual([
      {
        provider: 'ollama',
        model: 'gemma3:4b',
        label: 'gemma3:4b',
        note: 'installed',
        current: false,
      },
    ]);
  });

  it('puts installed local tags first and keeps the given order', () => {
    const groups = catalog({
      keyed: ['anthropic'],
      localModels: ['qwen3:8b', 'gemma3:4b'],
    });

    expect(groups.map((candidate) => candidate.label)).toEqual([
      'Local (Ollama)',
      'Anthropic',
      'Mock (offline fixtures)',
    ]);
    expect(group(groups, 'Local (Ollama)').entries).toEqual([
      {
        provider: 'ollama',
        model: 'qwen3:8b',
        label: 'qwen3:8b',
        note: 'installed',
        current: false,
      },
      {
        provider: 'ollama',
        model: 'gemma3:4b',
        label: 'gemma3:4b',
        note: 'installed',
        current: false,
      },
    ]);
  });

  it('hides OpenCode Go until a base URL is set', () => {
    expect(catalog({ keyed: ['opencode'] }).map((candidate) => candidate.label)).toEqual([
      'Mock (offline fixtures)',
    ]);

    const groups = catalog({
      keyed: ['opencode'],
      opencodeBaseUrl: '  https://gateway.example/v1  ',
    });
    expect(groups.map((candidate) => candidate.label)).toEqual([
      'OpenCode Go',
      'Mock (offline fixtures)',
    ]);
    expect(group(groups, 'OpenCode Go').entries.map((entry) => entry.note)).toEqual([
      'subscription',
      'subscription',
      'subscription',
    ]);
  });

  it('counts entries across groups', () => {
    const groups = catalog({ keyed: ['anthropic'], localModels: ['qwen3:4b'] });

    expect(catalogEntryCount(groups)).toBe(4);
  });

  it('flags only the exact current pair', () => {
    const groups = catalog({
      keyed: ['anthropic'],
      current: { provider: 'anthropic', model: 'claude-haiku-4-5' },
    });

    const entries = group(groups, 'Anthropic').entries;
    expect(entries.map((entry) => [entry.model, entry.current])).toEqual([
      ['claude-sonnet-4-6', false],
      ['claude-haiku-4-5', true],
    ]);
    expect(
      groups
        .filter((candidate) => candidate.provider !== 'anthropic')
        .flatMap((candidate) => candidate.entries)
        .every((entry) => !entry.current),
    ).toBe(true);
  });

  it('appends an unavailable current model to its existing group once', () => {
    const groups = catalog({
      keyed: ['anthropic'],
      current: { provider: 'anthropic', model: 'claude-3-opus' },
    });

    expect(groups.map((candidate) => candidate.label)).toEqual([
      'Anthropic',
      'Mock (offline fixtures)',
    ]);
    expect(group(groups, 'Anthropic').entries).toEqual([
      expect.objectContaining({ model: 'claude-sonnet-4-6', current: false }),
      expect.objectContaining({ model: 'claude-haiku-4-5', current: false }),
      {
        provider: 'anthropic',
        model: 'claude-3-opus',
        label: 'claude-3-opus',
        note: 'unavailable',
        current: true,
      },
    ]);
    expect(
      group(groups, 'Anthropic').entries.filter((entry) => entry.model === 'claude-3-opus'),
    ).toHaveLength(1);
  });

  it('adds a current-provider group at the top when no group exists', () => {
    const groups = catalog({
      keyed: ['anthropic'],
      localModels: ['qwen3:4b'],
      current: { provider: 'openai', model: 'gpt-6-luna' },
    });

    expect(groups.map((candidate) => candidate.label)).toEqual([
      'OpenAI (current)',
      'Local (Ollama)',
      'Anthropic',
      'Mock (offline fixtures)',
    ]);
    expect(group(groups, 'OpenAI (current)').entries).toEqual([
      {
        provider: 'openai',
        model: 'gpt-6-luna',
        label: 'gpt-6-luna',
        note: 'unavailable',
        current: true,
      },
    ]);
  });

  it('marks an uninstalled local current tag as not installed', () => {
    const groups = catalog({
      localModels: ['qwen3:4b'],
      current: { provider: 'ollama', model: 'gemma3:4b' },
    });

    expect(group(groups, 'Local (Ollama)').entries).toEqual([
      expect.objectContaining({ model: 'qwen3:4b', note: 'installed', current: false }),
      {
        provider: 'ollama',
        model: 'gemma3:4b',
        label: 'gemma3:4b',
        note: 'not installed',
        current: true,
      },
    ]);
  });

  it('keeps Mock last in every shape', () => {
    const shapes: Partial<CatalogInput>[] = [
      {},
      { keyed: ['anthropic'] },
      { localModels: ['qwen3:4b'] },
      { keyed: ['anthropic'], localModels: ['qwen3:4b'] },
      { keyed: ['openai'], current: { provider: 'google', model: 'gemini-2.5-flash' } },
    ];

    for (const shape of shapes) {
      const labels = catalog(shape).map((candidate) => candidate.label);
      expect(labels.at(-1)).toBe('Mock (offline fixtures)');
    }
  });

  it('trims ids and ignores blanks and duplicates', () => {
    const groups = catalog({
      localModels: ['', '   ', ' qwen3:4b ', 'qwen3:4b'],
      current: { provider: 'ollama', model: ' qwen3:4b ' },
    });

    expect(group(groups, 'Local (Ollama)').entries).toEqual([
      {
        provider: 'ollama',
        model: 'qwen3:4b',
        label: 'qwen3:4b',
        note: 'installed',
        current: true,
      },
    ]);
  });

  it('does not add an entry for a blank current model', () => {
    const groups = catalog({
      localModels: ['qwen3:4b'],
      current: { provider: 'ollama', model: '   ' },
    });

    expect(groups.map((candidate) => candidate.label)).toEqual([
      'Local (Ollama)',
      'Mock (offline fixtures)',
    ]);
    expect(catalogEntryCount(groups)).toBe(2);
  });
});

describe('priceNoteFor', () => {
  const cases: { label: string; model: string; expected: string }[] = [
    {
      label: 'prints whole-dollar rates bare',
      model: 'claude-sonnet-4-6',
      expected: '$3 / $15 per 1M',
    },
    {
      label: 'prints sub-dollar rates with two decimals',
      model: 'gpt-6-luna',
      expected: '$0.10 / $0.50 per 1M',
    },
    {
      label: 'keeps a fractional output at two decimals',
      model: 'gpt-5.6-luna',
      expected: '$0.20 / $1.20 per 1M',
    },
    { label: 'prints a one-dollar rate bare', model: 'gpt-6.1-terra', expected: '$1 / $5 per 1M' },
    {
      label: 'rounds a quarter to two decimals',
      model: 'gpt-5.4-mini',
      expected: '$0.75 / $4.50 per 1M',
    },
    { label: 'falls back for an unlisted id', model: 'house-model-2', expected: 'no price listed' },
  ];

  it.each(cases)('$label', ({ model, expected }) => {
    expect(priceNoteFor(model)).toBe(expected);
  });
});
