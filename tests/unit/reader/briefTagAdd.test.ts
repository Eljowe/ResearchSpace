import { describe, expect, it } from 'vitest';
import { TAG_LIMIT, TAG_MAX_CHARS } from '../../../src/lib/tags';
import { briefTagAction } from '../../../src/features/reader/briefTagAdd';

const chip = (tag: string) => ({ tag });

describe('briefTagAction', () => {
  it('adds every chip and reports the stored union', () => {
    expect(briefTagAction(['library'], [chip('grounded'), chip('methods')])).toEqual({
      kind: 'add',
      tags: ['library', 'grounded', 'methods'],
      added: ['grounded', 'methods'],
    });
  });

  it('adds only the chips the paper does not already carry', () => {
    expect(briefTagAction(['library'], [chip('library'), chip('methods')])).toEqual({
      kind: 'add',
      tags: ['library', 'methods'],
      added: ['methods'],
    });
  });

  it('also adds when the paper has no tags yet', () => {
    expect(briefTagAction([], [chip('grounded')])).toEqual({
      kind: 'add',
      tags: ['grounded'],
      added: ['grounded'],
    });
  });

  it('compares case-insensitively and ignores surrounding space', () => {
    expect(briefTagAction(['Cohort'], [chip('  cohort ')])).toEqual({ kind: 'duplicate' });
  });

  it('reports duplicate when every chip is already on the paper', () => {
    expect(briefTagAction(['a', 'b'], [chip('B'), chip('a')])).toEqual({ kind: 'duplicate' });
  });

  it('reports duplicate for an empty chip list', () => {
    expect(briefTagAction(['a'], [])).toEqual({ kind: 'duplicate' });
  });

  it('ignores blank chips rather than treating them as a new tag', () => {
    expect(briefTagAction(['a'], [chip('   ')])).toEqual({ kind: 'duplicate' });
  });

  it('reports limit when the union would exceed the cap, adding nothing', () => {
    const current = Array.from({ length: TAG_LIMIT - 1 }, (_, index) => `t${index}`);
    expect(briefTagAction(current, [chip('one'), chip('two')])).toEqual({ kind: 'limit' });
  });

  it('reports too-long when a chip exceeds the character cap, adding nothing', () => {
    expect(briefTagAction(['kept'], [chip('x'.repeat(TAG_MAX_CHARS + 1))])).toEqual({
      kind: 'too-long',
    });
  });

  it('allows a union that lands exactly on the cap', () => {
    const current = Array.from({ length: TAG_LIMIT - 1 }, (_, index) => `t${index}`);
    expect(briefTagAction(current, [chip('last')])).toEqual({
      kind: 'add',
      tags: [...current, 'last'],
      added: ['last'],
    });
  });
});
