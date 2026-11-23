import { describe, expect, it, vi } from 'vitest';
import { createModalStack } from '../../../src/features/library/modalStack';

describe('createModalStack', () => {
  it('starts empty', () => {
    const stack = createModalStack();

    expect(stack.size()).toBe(0);
    expect(stack.top()).toBeUndefined();
    expect(stack.closeTop()).toBe(false);
  });

  it('closes the most recently opened surface first', () => {
    const stack = createModalStack();
    const closed: string[] = [];

    stack.push(() => closed.push('import'));
    stack.push(() => closed.push('duplicate'));
    expect(stack.size()).toBe(2);

    expect(stack.closeTop()).toBe(true);
    expect(closed).toEqual(['duplicate']);

    expect(stack.closeTop()).toBe(true);
    expect(closed).toEqual(['duplicate', 'import']);

    expect(stack.closeTop()).toBe(false);
    expect(closed).toEqual(['duplicate', 'import']);
  });

  it('reports the top entry and removes a released one from the middle', () => {
    const stack = createModalStack();
    const first = (): void => undefined;
    const second = (): void => undefined;

    const releaseFirst = stack.push(first);
    expect(stack.top()).toBe(first);

    stack.push(second);
    expect(stack.top()).toBe(second);
    expect(stack.size()).toBe(2);

    releaseFirst();
    expect(stack.top()).toBe(second);
    expect(stack.size()).toBe(1);
  });

  it('releases idempotently; a released entry cannot close', () => {
    const stack = createModalStack();
    const close = vi.fn();

    const release = stack.push(close);
    release();
    release();

    expect(stack.size()).toBe(0);
    expect(stack.closeTop()).toBe(false);
    expect(close).not.toHaveBeenCalled();
  });

  it('never closes a released non-top entry', () => {
    const stack = createModalStack();
    const inner = vi.fn();
    const outer = vi.fn();

    const releaseInner = stack.push(inner);
    stack.push(outer);
    releaseInner();

    expect(stack.top()).toBe(outer);
    expect(inner).not.toHaveBeenCalled();

    expect(stack.closeTop()).toBe(true);
    expect(outer).toHaveBeenCalledTimes(1);
    expect(stack.size()).toBe(0);
  });
});
