/**
 * Settings tab model (`features/settings/settingsTabs`).
 *
 * The tab strip's whole contract lives here: which ids exist, how a stored or
 * URL value is parsed, which source wins, and that blocked storage never
 * throws. The DOM contract (roles, roving tabindex) is covered by
 * `tests/e2e/settings-tabs.spec.ts`.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  SETTINGS_TABS,
  SETTINGS_TAB_KEY,
  SETTINGS_TAB_LABELS,
  parseSettingsTab,
  readSettingsTab,
  resolveSettingsTab,
  writeSettingsTab,
} from '../../../src/features/settings/settingsTabs';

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

/** Installs the fake storage as `window.localStorage` for one test. */
function withStorage(entries: Record<string, string>): Storage {
  const storage = fakeStorage(entries);
  vi.stubGlobal('window', { localStorage: storage });
  return storage;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('SETTINGS_TABS', () => {
  it('lists the four implemented sections in screen order', () => {
    expect(SETTINGS_TABS).toEqual(['providers', 'storage', 'privacy', 'about']);
    expect(SETTINGS_TABS.map((tab) => SETTINGS_TAB_LABELS[tab])).toEqual([
      'Providers',
      'Storage',
      'Privacy',
      'About',
    ]);
  });

  it('namespaces the remembered selection under the versioned key', () => {
    expect(SETTINGS_TAB_KEY).toBe('researchSpace.settings.tab.v1');
  });
});

describe('parseSettingsTab', () => {
  it.each([
    ['a lowercase id', 'providers', 'providers'],
    ['another id', 'storage', 'storage'],
    ['privacy', 'privacy', 'privacy'],
    ['about', 'about', 'about'],
    ['mixed case', 'Storage', 'storage'],
    ['all caps', 'ABOUT', 'about'],
    ['surrounding whitespace', '  privacy  ', 'privacy'],
    ['a tab inside the padding', '\tproviders\n', 'providers'],
    ['an unknown id', 'models', null],
    ['a nearly right id', 'providerss', null],
    ['an empty string', '', null],
    ['whitespace only', '   ', null],
    ['null', null, null],
    ['undefined', undefined, null],
    ['a number', 3, null],
    ['an object', { tab: 'about' }, null],
    ['an array', ['about'], null],
  ])('%s', (_label, value, expected) => {
    expect(parseSettingsTab(value)).toBe(expected);
  });
});

describe('resolveSettingsTab', () => {
  it.each([
    ['nothing anywhere falls back to Providers', undefined, null, 'providers'],
    ['the stored tab wins over the default', undefined, 'about', 'about'],
    ['the URL wins over the stored tab', 'storage', 'about', 'storage'],
    ['only the URL is set', 'privacy', null, 'privacy'],
    ['a junk URL falls through to storage', 'models', 'privacy', 'privacy'],
    ['a junk URL with no storage falls to Providers', 'nope', null, 'providers'],
    ['a padded URL id still wins', ' about ', 'storage', 'about'],
    ['a non-string URL falls through to storage', 7, 'storage', 'storage'],
  ] as const)('%s', (_label, urlTab, stored, expected) => {
    expect(resolveSettingsTab(urlTab, stored)).toBe(expected);
  });
});

describe('settings tab storage', () => {
  it('round-trips the chosen tab', () => {
    const storage = withStorage({});
    expect(readSettingsTab()).toBeNull();

    writeSettingsTab('privacy');
    expect(storage.getItem(SETTINGS_TAB_KEY)).toBe('privacy');
    expect(readSettingsTab()).toBe('privacy');

    writeSettingsTab('about');
    expect(readSettingsTab()).toBe('about');
  });

  it.each([
    ['an unknown id', 'models'],
    ['an empty value', ''],
    ['a value with stray whitespace', '  Storage '],
  ])('reads %s through the parser', (_label, stored) => {
    withStorage({ [SETTINGS_TAB_KEY]: stored });
    expect(readSettingsTab()).toBe(stored === '  Storage ' ? 'storage' : null);
  });

  it('returns null when reading storage throws', () => {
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
    expect(readSettingsTab()).toBeNull();
  });

  it('does not throw when writing storage fails', () => {
    vi.stubGlobal('window', {
      localStorage: {
        getItem: () => null,
        setItem: () => {
          throw new Error('quota exceeded');
        },
      },
    });
    expect(() => writeSettingsTab('about')).not.toThrow();
  });
});
