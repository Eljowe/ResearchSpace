import { describe, expect, it } from 'vitest';
import {
  bulkProgressText,
  bulkSummaryText,
  checkedIdsInOrder,
  exportSelection,
  paperCount,
  setCheckedIds,
  toggleCheckedId,
} from '../../../src/features/library/bulkModel';

describe('toggleCheckedId', () => {
  it('adds then removes without mutating the input set', () => {
    const empty = new Set<string>();
    const one = toggleCheckedId(empty, 'a');

    expect([...one]).toEqual(['a']);
    expect(empty.size).toBe(0);
    expect([...toggleCheckedId(one, 'a')]).toEqual([]);
  });
});

describe('setCheckedIds', () => {
  it('selects and clears a group, leaving other ids alone', () => {
    const start = new Set(['keep']);
    const all = setCheckedIds(start, ['a', 'b'], true);

    expect([...all].sort()).toEqual(['a', 'b', 'keep']);
    expect([...setCheckedIds(all, ['a', 'b'], false)]).toEqual(['keep']);
    expect([...start]).toEqual(['keep']);
  });
});

describe('checkedIdsInOrder', () => {
  it('follows list order and skips ids the list no longer shows', () => {
    const checked = new Set(['c', 'gone', 'b']);

    expect(checkedIdsInOrder(checked, [{ id: 'a' }, { id: 'b' }, { id: 'c' }])).toEqual(['b', 'c']);
  });
});

describe('exportSelection', () => {
  const rows = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];

  it('exports every checked row in list order', () => {
    expect(exportSelection(new Set(['c', 'a']), rows, 'b')).toEqual(['a', 'c']);
  });

  it('falls back to the inspected row when nothing is ticked', () => {
    expect(exportSelection(new Set(), rows, 'b')).toEqual(['b']);
  });

  it('stays empty when neither a checked nor an inspected row is on screen', () => {
    expect(exportSelection(new Set(), rows, 'gone')).toEqual([]);
    expect(exportSelection(new Set(), rows, null)).toEqual([]);
  });
});

describe('paperCount', () => {
  it('pluralises everything but one', () => {
    expect(paperCount(0)).toBe('0 papers');
    expect(paperCount(1)).toBe('1 paper');
    expect(paperCount(2)).toBe('2 papers');
    expect(paperCount(12)).toBe('12 papers');
  });
});

describe('bulkProgressText', () => {
  it('names the action and the count', () => {
    expect(bulkProgressText('tag', 25, 200)).toBe('Adding tag: 25 of 200 papers…');
    expect(bulkProgressText('status', 1, 3)).toBe('Setting status: 1 of 3 papers…');
    expect(bulkProgressText('delete', 0, 1)).toBe('Deleting: 0 of 1 paper…');
  });
});

describe('bulkSummaryText', () => {
  it('states a zero result', () => {
    expect(bulkSummaryText({ action: 'delete', succeeded: 0, skipped: 0, failed: 0 })).toBe(
      '0 papers deleted.',
    );
    expect(bulkSummaryText({ action: 'tag', succeeded: 0, skipped: 0, failed: 0 })).toBe(
      'Tag added to 0 papers.',
    );
  });

  it('states a single paper', () => {
    expect(bulkSummaryText({ action: 'delete', succeeded: 1, skipped: 0, failed: 0 })).toBe(
      '1 paper deleted.',
    );
    expect(bulkSummaryText({ action: 'status', succeeded: 1, skipped: 0, failed: 0 })).toBe(
      'Reading status set for 1 paper.',
    );
  });

  it('states many papers in each action’s wording', () => {
    expect(bulkSummaryText({ action: 'tag', succeeded: 12, skipped: 0, failed: 0 })).toBe(
      'Tag added to 12 papers.',
    );
    expect(bulkSummaryText({ action: 'delete', succeeded: 12, skipped: 0, failed: 0 })).toBe(
      '12 papers deleted.',
    );
    expect(bulkSummaryText({ action: 'status', succeeded: 12, skipped: 0, failed: 0 })).toBe(
      'Reading status set for 12 papers.',
    );
  });

  it('appends the unchanged and failed tails as counts', () => {
    expect(bulkSummaryText({ action: 'tag', succeeded: 10, skipped: 2, failed: 0 })).toBe(
      'Tag added to 10 papers. 2 unchanged.',
    );
    expect(bulkSummaryText({ action: 'tag', succeeded: 10, skipped: 2, failed: 1 })).toBe(
      'Tag added to 10 papers. 2 unchanged; 1 failed.',
    );
    expect(bulkSummaryText({ action: 'status', succeeded: 0, skipped: 0, failed: 3 })).toBe(
      'Reading status set for 0 papers. 3 failed.',
    );
    expect(bulkSummaryText({ action: 'delete', succeeded: 11, skipped: 0, failed: 1 })).toBe(
      '11 papers deleted. 1 failed.',
    );
  });

  it('cannot leak command text: a failure is only its count', () => {
    const text = bulkSummaryText({ action: 'delete', succeeded: 0, skipped: 0, failed: 2 });

    expect(text).toBe('0 papers deleted. 2 failed.');
    expect(text).not.toMatch(/E_[A-Z]/);
    expect(text).not.toMatch(/No source|path|failed to/i);
  });
});
