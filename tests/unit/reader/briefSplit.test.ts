import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BRIEF_SPLIT_HANDLE_HEIGHT,
  BRIEF_SPLIT_STORAGE_KEY,
  CLAIMS_MIN_HEIGHT,
  GROUNDING_DEFAULT_HEIGHT,
  GROUNDING_FLOOR_HEIGHT,
  GROUNDING_MAX_HEIGHT,
  GROUNDING_MIN_HEIGHT,
  clampGroundingHeight,
  groundingHeightRange,
  readBriefSplit,
  writeBriefSplit,
} from '../../../src/features/reader/briefSplit';

const STATIC_FLOOR = CLAIMS_MIN_HEIGHT + BRIEF_SPLIT_HANDLE_HEIGHT;

describe('groundingHeightRange', () => {
  it.each([
    ['a 700 px brief body', 700, 160, 700 - STATIC_FLOOR],
    ['a 500 px brief body', 500, 160, 500 - STATIC_FLOOR],
    ['a 500 px body can still grow past the default', 500, 160, 500 - STATIC_FLOOR],
    ['a 288 px body drops the grounding floor to what is left', 288, 120, 288 - STATIC_FLOOR],
    ['a 260 px body keeps the absolute floor', 260, GROUNDING_FLOOR_HEIGHT, GROUNDING_FLOOR_HEIGHT],
    ['a very tall brief body is capped', 4000, 160, GROUNDING_MAX_HEIGHT],
    ['zero means not measured yet', 0, 160, GROUNDING_MAX_HEIGHT],
    ['a negative height is not measured yet', -10, 160, GROUNDING_MAX_HEIGHT],
    ['a non-finite height is not measured yet', Number.NaN, 160, GROUNDING_MAX_HEIGHT],
  ])('%s', (_label, body, expectedMin, expectedMax) => {
    expect(groundingHeightRange(body)).toEqual({ min: expectedMin, max: expectedMax });
  });

  it('never oversubscribes a pane tall enough to keep both floors', () => {
    for (const body of [288, 400, 700, 1200]) {
      const { max } = groundingHeightRange(body);
      expect(max + STATIC_FLOOR, `a ${body} px pane is oversubscribed`).toBeLessThanOrEqual(body);
    }
  });
});

describe('clampGroundingHeight', () => {
  const body = 700;

  it.each([
    ['a value inside the range stays', 320, 320],
    ['rounds to whole pixels', 320.6, 321],
    ['below the grounding floor rises to it', 40, GROUNDING_MIN_HEIGHT],
    ['above the available room falls to the maximum', 2000, 700 - STATIC_FLOOR],
    ['the default is used for NaN', Number.NaN, GROUNDING_DEFAULT_HEIGHT],
    ['the default is used for Infinity', Number.POSITIVE_INFINITY, GROUNDING_DEFAULT_HEIGHT],
  ])('%s', (_label, value, expected) => {
    expect(clampGroundingHeight(value, body)).toBe(expected);
  });

  it('drops below 160 only when a short pane cannot afford both minimums', () => {
    const short = clampGroundingHeight(GROUNDING_DEFAULT_HEIGHT, 288);
    expect(short).toBe(288 - STATIC_FLOOR);
    expect(short).toBeLessThan(GROUNDING_MIN_HEIGHT);
    expect(short).toBeGreaterThanOrEqual(GROUNDING_FLOOR_HEIGHT);
  });

  it('never shrinks the grounding block below its absolute floor', () => {
    expect(clampGroundingHeight(GROUNDING_DEFAULT_HEIGHT, 200)).toBe(GROUNDING_FLOOR_HEIGHT);
  });

  it('leaves a stored height alone until the pane has been measured', () => {
    expect(clampGroundingHeight(420, 0)).toBe(420);
    expect(clampGroundingHeight(2000, 0)).toBe(GROUNDING_MAX_HEIGHT);
  });
});

function fakeStorage(initial: Record<string, string>): Storage {
  const store = new Map(Object.entries(initial));
  return {
    get length() {
      return store.size;
    },
    clear: () => store.clear(),
    getItem: (key: string) => store.get(key) ?? null,
    key: (index: number) => [...store.keys()][index] ?? null,
    removeItem: (key: string) => {
      store.delete(key);
    },
    setItem: (key: string, value: string) => {
      store.set(key, value);
    },
  };
}

function withStorage(entries: Record<string, string>): Storage {
  const storage = fakeStorage(entries);
  vi.stubGlobal('window', { localStorage: storage });
  return storage;
}

describe('brief split storage', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('falls back to the default with no stored payload', () => {
    withStorage({});
    expect(readBriefSplit()).toBe(GROUNDING_DEFAULT_HEIGHT);
  });

  it('reads a stored height', () => {
    withStorage({ [BRIEF_SPLIT_STORAGE_KEY]: JSON.stringify({ grounding: 260 }) });
    expect(readBriefSplit()).toBe(260);
  });

  it.each([
    ['malformed JSON', '{not json'],
    ['a non-object payload', '300'],
    ['a missing field', JSON.stringify({ height: 300 })],
    ['the rail split payload', JSON.stringify({ annotations: 300 })],
    ['a wrong field type', JSON.stringify({ grounding: 'tall' })],
    ['a fractional height', JSON.stringify({ grounding: 300.5 })],
    ['below the absolute floor', JSON.stringify({ grounding: GROUNDING_FLOOR_HEIGHT - 1 })],
    ['above the static ceiling', JSON.stringify({ grounding: GROUNDING_MAX_HEIGHT + 1 })],
  ])('falls back to the default for %s', (_label, raw) => {
    withStorage({ [BRIEF_SPLIT_STORAGE_KEY]: raw });
    expect(readBriefSplit()).toBe(GROUNDING_DEFAULT_HEIGHT);
  });

  it('writes and reads back the height', () => {
    const storage = withStorage({});
    writeBriefSplit(264);
    expect(JSON.parse(storage.getItem(BRIEF_SPLIT_STORAGE_KEY) ?? 'null')).toEqual({
      grounding: 264,
    });
    expect(readBriefSplit()).toBe(264);
  });

  it('rounds on write', () => {
    const storage = withStorage({});
    writeBriefSplit(264.6);
    expect(JSON.parse(storage.getItem(BRIEF_SPLIT_STORAGE_KEY) ?? 'null')).toEqual({
      grounding: 265,
    });
  });

  it('does not throw when storage itself throws', () => {
    vi.stubGlobal('window', {
      localStorage: {
        getItem: () => {
          throw new Error('denied');
        },
        setItem: () => {
          throw new Error('denied');
        },
      },
    });
    expect(readBriefSplit()).toBe(GROUNDING_DEFAULT_HEIGHT);
    expect(() => writeBriefSplit(300)).not.toThrow();
  });
});
