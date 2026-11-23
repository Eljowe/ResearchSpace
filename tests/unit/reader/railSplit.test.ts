import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ANNOTATIONS_DEFAULT_HEIGHT,
  ANNOTATIONS_FLOOR_HEIGHT,
  ANNOTATIONS_MAX_HEIGHT,
  ANNOTATIONS_MIN_HEIGHT,
  RAIL_FOOTER_HEIGHT,
  RAIL_HEAD_HEIGHT,
  RAIL_SPLIT_HANDLE_HEIGHT,
  RAIL_SPLIT_STORAGE_KEY,
  SECTIONS_MIN_HEIGHT,
  annotationsHeightRange,
  clampAnnotationsHeight,
  readRailSplit,
  writeRailSplit,
} from '../../../src/features/reader/railSplit';

const CHROME = RAIL_HEAD_HEIGHT + RAIL_FOOTER_HEIGHT + RAIL_SPLIT_HANDLE_HEIGHT;

describe('annotationsHeightRange', () => {
  it.each([
    ['a 600 px rail', 600, 160, 600 - CHROME - SECTIONS_MIN_HEIGHT],
    ['a 900 px rail', 900, 160, 900 - CHROME - SECTIONS_MIN_HEIGHT],
    ['a 500 px rail', 500, 160, 500 - CHROME - SECTIONS_MIN_HEIGHT],
    [
      'a 420 px rail drops the annotation floor to what is left',
      420,
      420 - CHROME - SECTIONS_MIN_HEIGHT,
      420 - CHROME - SECTIONS_MIN_HEIGHT,
    ],
    ['a very tall rail is capped', 4000, 160, ANNOTATIONS_MAX_HEIGHT],
    ['a rail below the absolute floor', 300, ANNOTATIONS_FLOOR_HEIGHT, ANNOTATIONS_FLOOR_HEIGHT],
    ['zero means not measured yet', 0, 160, ANNOTATIONS_MAX_HEIGHT],
    ['a negative height is not measured yet', -10, 160, ANNOTATIONS_MAX_HEIGHT],
    ['a non-finite height is not measured yet', Number.NaN, 160, ANNOTATIONS_MAX_HEIGHT],
  ])('%s', (_label, rail, expectedMin, expectedMax) => {
    expect(annotationsHeightRange(rail)).toEqual({
      min: expectedMin,
      max: expectedMax,
    });
  });
});

describe('clampAnnotationsHeight', () => {
  const rail = 900;

  it.each([
    ['a value inside the range stays', 320, 320],
    ['rounds to whole pixels', 320.6, 321],
    ['below the annotation floor rises to it', 40, ANNOTATIONS_MIN_HEIGHT],
    ['above the available room falls to the maximum', 2000, 900 - CHROME - SECTIONS_MIN_HEIGHT],
    ['the default is used for NaN', Number.NaN, ANNOTATIONS_DEFAULT_HEIGHT],
    ['the default is used for Infinity', Number.POSITIVE_INFINITY, ANNOTATIONS_DEFAULT_HEIGHT],
  ])('%s', (_label, value, expected) => {
    expect(clampAnnotationsHeight(value, rail)).toBe(expected);
  });

  it('drops below 160 only when a short rail cannot afford both floors', () => {
    const short = clampAnnotationsHeight(ANNOTATIONS_DEFAULT_HEIGHT, 420);
    expect(short).toBe(420 - CHROME - SECTIONS_MIN_HEIGHT);
    expect(short).toBeLessThan(ANNOTATIONS_MIN_HEIGHT);
    expect(short).toBeGreaterThanOrEqual(ANNOTATIONS_FLOOR_HEIGHT);
  });

  it('never shrinks the annotation panel below its absolute floor', () => {
    const tiny = clampAnnotationsHeight(ANNOTATIONS_DEFAULT_HEIGHT, 200);
    expect(tiny).toBe(ANNOTATIONS_FLOOR_HEIGHT);
  });

  it('leaves a stored height alone until the rail has been measured', () => {
    expect(clampAnnotationsHeight(700, 0)).toBe(700);
    expect(clampAnnotationsHeight(2000, 0)).toBe(ANNOTATIONS_MAX_HEIGHT);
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

describe('rail split storage', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('falls back to the default with no stored payload', () => {
    withStorage({});
    expect(readRailSplit()).toBe(ANNOTATIONS_DEFAULT_HEIGHT);
  });

  it('reads a stored height', () => {
    withStorage({ [RAIL_SPLIT_STORAGE_KEY]: JSON.stringify({ annotations: 360 }) });
    expect(readRailSplit()).toBe(360);
  });

  it.each([
    ['malformed JSON', '{not json'],
    ['a non-object payload', '340'],
    ['a missing field', JSON.stringify({ height: 340 })],
    ['a wrong field type', JSON.stringify({ annotations: 'tall' })],
    ['a fractional height', JSON.stringify({ annotations: 300.5 })],
    ['below the absolute floor', JSON.stringify({ annotations: ANNOTATIONS_FLOOR_HEIGHT - 1 })],
    ['above the static ceiling', JSON.stringify({ annotations: ANNOTATIONS_MAX_HEIGHT + 1 })],
  ])('falls back to the default for %s', (_label, raw) => {
    withStorage({ [RAIL_SPLIT_STORAGE_KEY]: raw });
    expect(readRailSplit()).toBe(ANNOTATIONS_DEFAULT_HEIGHT);
  });

  it('writes and reads back the height', () => {
    const storage = withStorage({});
    writeRailSplit(304);
    expect(JSON.parse(storage.getItem(RAIL_SPLIT_STORAGE_KEY) ?? 'null')).toEqual({
      annotations: 304,
    });
    expect(readRailSplit()).toBe(304);
  });

  it('rounds on write', () => {
    const storage = withStorage({});
    writeRailSplit(304.6);
    expect(JSON.parse(storage.getItem(RAIL_SPLIT_STORAGE_KEY) ?? 'null')).toEqual({
      annotations: 305,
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
    expect(readRailSplit()).toBe(ANNOTATIONS_DEFAULT_HEIGHT);
    expect(() => writeRailSplit(300)).not.toThrow();
  });
});
