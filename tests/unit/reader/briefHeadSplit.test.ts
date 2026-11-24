import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BRIEF_CLAIMS_MIN_HEIGHT,
  BRIEF_HEAD_FLOOR,
  BRIEF_HEAD_MAX_HEIGHT,
  BRIEF_HEAD_MIN,
  BRIEF_HEAD_SPLIT_STORAGE_KEY,
  BRIEF_SPLIT_HANDLE_HEIGHT,
  briefHeadRange,
  clampBriefHeadHeight,
  readBriefHeadSplit,
  writeBriefHeadSplit,
} from '../../../src/features/reader/briefHeadSplit';

const STATIC_FLOOR = BRIEF_CLAIMS_MIN_HEIGHT + BRIEF_SPLIT_HANDLE_HEIGHT;

describe('briefHeadRange', () => {
  it.each([
    ['a 900 px brief pane', 900, BRIEF_HEAD_MIN, 900 - STATIC_FLOOR],
    ['a 700 px brief pane', 700, BRIEF_HEAD_MIN, 700 - STATIC_FLOOR],
    ['a 500 px brief pane', 500, BRIEF_HEAD_MIN, 500 - STATIC_FLOOR],
    ['a 288 px pane still affords the normal minimum', 288, BRIEF_HEAD_MIN, 288 - STATIC_FLOOR],
    ['a 200 px pane keeps the absolute floor', 200, BRIEF_HEAD_FLOOR, BRIEF_HEAD_FLOOR],
    ['a very tall pane is capped', 4000, BRIEF_HEAD_MIN, BRIEF_HEAD_MAX_HEIGHT],
    ['zero means not measured yet', 0, BRIEF_HEAD_MIN, BRIEF_HEAD_MAX_HEIGHT],
    ['a negative height is not measured yet', -10, BRIEF_HEAD_MIN, BRIEF_HEAD_MAX_HEIGHT],
    ['a non-finite height is not measured yet', Number.NaN, BRIEF_HEAD_MIN, BRIEF_HEAD_MAX_HEIGHT],
    [
      'an infinite height is not measured yet',
      Number.POSITIVE_INFINITY,
      BRIEF_HEAD_MIN,
      BRIEF_HEAD_MAX_HEIGHT,
    ],
  ])('%s', (_label, pane, expectedMin, expectedMax) => {
    expect(briefHeadRange(pane)).toEqual({ min: expectedMin, max: expectedMax });
  });

  it('never oversubscribes a pane tall enough to keep both floors', () => {
    for (const pane of [288, 400, 700, 900, 1200]) {
      const { max } = briefHeadRange(pane);
      expect(max + STATIC_FLOOR, `a ${pane} px pane is oversubscribed`).toBeLessThanOrEqual(pane);
    }
  });
});

describe('clampBriefHeadHeight', () => {
  const pane = 900;

  it.each([
    ['a value inside the range stays', 320, 320],
    ['rounds to whole pixels', 320.6, 321],
    ['below the head floor rises to it', 40, BRIEF_HEAD_MIN],
    ['above the available room falls to the maximum', 2000, 900 - STATIC_FLOOR],
    ['the minimum is used for NaN', Number.NaN, BRIEF_HEAD_MIN],
    ['the minimum is used for Infinity', Number.POSITIVE_INFINITY, BRIEF_HEAD_MIN],
  ])('%s', (_label, value, expected) => {
    expect(clampBriefHeadHeight(value, pane)).toBe(expected);
  });

  it('drops below 96 only when a short pane cannot afford both minimums', () => {
    const short = clampBriefHeadHeight(300, 250);
    expect(short).toBe(250 - STATIC_FLOOR);
    expect(short).toBeLessThan(BRIEF_HEAD_MIN);
    expect(short).toBeGreaterThanOrEqual(BRIEF_HEAD_FLOOR);
  });

  it('never shrinks the head below its absolute floor', () => {
    expect(clampBriefHeadHeight(300, 200)).toBe(BRIEF_HEAD_FLOOR);
  });

  it('leaves a stored height alone until the pane has been measured', () => {
    expect(clampBriefHeadHeight(420, 0)).toBe(420);
    expect(clampBriefHeadHeight(2000, 0)).toBe(BRIEF_HEAD_MAX_HEIGHT);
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

describe('brief head split storage', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('is natural with no stored payload', () => {
    withStorage({});
    expect(readBriefHeadSplit()).toBeNull();
  });

  it('reads a stored height', () => {
    withStorage({ [BRIEF_HEAD_SPLIT_STORAGE_KEY]: JSON.stringify({ head: 260 }) });
    expect(readBriefHeadSplit()).toBe(260);
  });

  it.each([
    ['malformed JSON', '{not json'],
    ['a non-object payload', '300'],
    ['a missing field', JSON.stringify({ height: 300 })],
    ['the grounding split payload', JSON.stringify({ grounding: 300 })],
    ['a wrong field type', JSON.stringify({ head: 'tall' })],
    ['a fractional height', JSON.stringify({ head: 300.5 })],
    ['below the absolute floor', JSON.stringify({ head: BRIEF_HEAD_FLOOR - 1 })],
    ['above the static ceiling', JSON.stringify({ head: BRIEF_HEAD_MAX_HEIGHT + 1 })],
  ])('is natural for %s', (_label, raw) => {
    withStorage({ [BRIEF_HEAD_SPLIT_STORAGE_KEY]: raw });
    expect(readBriefHeadSplit()).toBeNull();
  });

  it('writes and reads back the height', () => {
    const storage = withStorage({});
    writeBriefHeadSplit(264);
    expect(JSON.parse(storage.getItem(BRIEF_HEAD_SPLIT_STORAGE_KEY) ?? 'null')).toEqual({
      head: 264,
    });
    expect(readBriefHeadSplit()).toBe(264);
  });

  it('rounds and clamps on write', () => {
    const storage = withStorage({});
    writeBriefHeadSplit(264.6);
    expect(JSON.parse(storage.getItem(BRIEF_HEAD_SPLIT_STORAGE_KEY) ?? 'null')).toEqual({
      head: 265,
    });

    writeBriefHeadSplit(10);
    expect(readBriefHeadSplit()).toBe(BRIEF_HEAD_FLOOR);

    writeBriefHeadSplit(4000);
    expect(readBriefHeadSplit()).toBe(BRIEF_HEAD_MAX_HEIGHT);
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
    expect(readBriefHeadSplit()).toBeNull();
    expect(() => writeBriefHeadSplit(300)).not.toThrow();
  });
});
