/**
 * Per-paper inspector drafts (library inspector). The page hands a draft back
 * only while the saved data it was written against is still the saved data, so
 * an old edit can never be shown over a newer save.
 */

import { describe, expect, it } from 'vitest';
import {
  clearDraft,
  draftBase,
  metadataFormKey,
  readDraft,
  writeDraft,
  type DraftRecord,
} from '../../../src/features/library/draftModel';

interface Draft {
  title: string;
}

function emptyMap(): Map<string, DraftRecord<Draft>> {
  return new Map();
}

describe('draftBase', () => {
  it('is stable for equal saved data and different once it changes', () => {
    expect(draftBase({ title: 'Attention' })).toBe(draftBase({ title: 'Attention' }));
    expect(draftBase({ title: 'Attention' })).not.toBe(draftBase({ title: 'BERT' }));
  });
});

describe('metadataFormKey', () => {
  it.each<{ label: string; left: [string, unknown]; right: [string, unknown]; equal: boolean }>([
    {
      label: 'equal saved data for the paper',
      left: ['s1', { title: 'Attention' }],
      right: ['s1', { title: 'Attention' }],
      equal: true,
    },
    {
      label: 'a newer save of the paper',
      left: ['s1', { title: 'Attention' }],
      right: ['s1', { title: 'Attention, revised' }],
      equal: false,
    },
    {
      label: 'another paper',
      left: ['s1', { title: 'Attention' }],
      right: ['s2', { title: 'Attention' }],
      equal: false,
    },
  ])('$label changes the key: $equal', ({ left, right, equal }) => {
    expect(metadataFormKey(...left) === metadataFormKey(...right)).toBe(equal);
  });

  // Regression: the mounted form used to write each keystroke against the
  // current saved CSL, so a save from elsewhere re-based the stale fields onto
  // the new record and `readDraft` handed them back after a reselection.
  it('keeps a draft written before an external save out of the newer record', () => {
    const records = emptyMap();
    const mounted = { title: 'old' };
    const newer = { title: 'new' };
    writeDraft(records, 's1', draftBase(mounted), { title: 'stale edit' });

    expect(metadataFormKey('s1', mounted)).not.toBe(metadataFormKey('s1', newer));
    expect(readDraft(records, 's1', draftBase(newer))).toBeUndefined();
  });
});

describe('readDraft', () => {
  it.each<{ label: string; seed: Map<string, DraftRecord<Draft>>; expected: Draft | undefined }>([
    {
      label: 'a paper never edited',
      seed: emptyMap(),
      expected: undefined,
    },
    {
      label: 'a draft written against the current save',
      seed: new Map([['s1', { base: draftBase({ title: 'A' }), value: { title: 'A, edited' } }]]),
      expected: { title: 'A, edited' },
    },
    {
      label: 'a draft written before the saved data moved',
      seed: new Map([['s1', { base: draftBase({ title: 'old' }), value: { title: 'stale' } }]]),
      expected: undefined,
    },
  ])('reads $label', ({ seed, expected }) => {
    expect(readDraft(seed, 's1', draftBase({ title: 'A' }))).toEqual(expected);
  });

  it('keeps one paper’s draft away from another paper', () => {
    const records = emptyMap();
    writeDraft(records, 's1', draftBase({ title: 'A' }), { title: 'edited' });

    expect(readDraft(records, 's2', draftBase({ title: 'B' }))).toBeUndefined();
  });
});

describe('writeDraft', () => {
  it('replaces a record left behind against older data', () => {
    const records = emptyMap();
    writeDraft(records, 's1', draftBase({ title: 'old' }), { title: 'stale' });
    const current = draftBase({ title: 'new' });
    writeDraft(records, 's1', current, { title: 'fresh' });

    expect(records.get('s1')).toEqual({ base: current, value: { title: 'fresh' } });
    expect(readDraft(records, 's1', current)).toEqual({ title: 'fresh' });
  });
});

describe('clearDraft', () => {
  it('drops only the saved or deleted paper’s draft', () => {
    const records = emptyMap();
    const base = draftBase({ title: 'A' });
    writeDraft(records, 's1', base, { title: 'one' });
    writeDraft(records, 's2', base, { title: 'two' });

    clearDraft(records, 's1');

    expect(readDraft(records, 's1', base)).toBeUndefined();
    expect(readDraft(records, 's2', base)).toEqual({ title: 'two' });
  });

  it('is safe for a paper with no draft', () => {
    const records = emptyMap();
    expect(() => clearDraft(records, 'unknown')).not.toThrow();
    expect(records.size).toBe(0);
  });
});
