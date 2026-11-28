import { afterEach, describe, expect, it } from 'vitest';
import {
  flushPendingSaves,
  pendingSaveCount,
  registerPendingSave,
} from '../../../src/services/pendingSaves';

/**
 * Regression for UI-02: a debounced writer must run when the window closes, the
 * close must stay bounded, and one failing writer must never trap the user.
 */

const disposers: Array<() => void> = [];

function register(label: string, flush: () => void | Promise<void>): void {
  disposers.push(registerPendingSave({ label, flush }));
}

afterEach(() => {
  while (disposers.length > 0) disposers.pop()?.();
});

describe('pending saves registry', () => {
  it('runs every registered flush and reports how many ran', async () => {
    const calls: string[] = [];
    register('note', () => {
      calls.push('note');
    });
    register('board', async () => {
      calls.push('board');
    });

    const outcome = await flushPendingSaves();

    expect(calls.sort()).toEqual(['board', 'note']);
    expect(outcome).toEqual({ flushed: 2, failed: 0, timedOut: false });
  });

  it('does nothing when nothing is registered', async () => {
    expect(pendingSaveCount()).toBe(0);
    await expect(flushPendingSaves()).resolves.toEqual({
      flushed: 0,
      failed: 0,
      timedOut: false,
    });
  });

  it('keeps flushing other writers when one throws, and never rejects', async () => {
    const calls: string[] = [];
    register('broken', () => {
      throw new Error('storage failed');
    });
    register('later', () => {
      calls.push('later');
    });

    const outcome = await flushPendingSaves();

    expect(calls).toEqual(['later']);
    expect(outcome.failed).toBe(1);
    expect(outcome.flushed).toBe(1);
  });

  it('gives up after the timeout so a hanging save cannot trap the window', async () => {
    register('never', () => new Promise<void>(() => {}));

    const outcome = await flushPendingSaves(20);

    expect(outcome.timedOut).toBe(true);
  });

  it('runs the newest writer first, so a child commits before its container writes', async () => {
    const order: string[] = [];
    register('board:layout', () => {
      order.push('layout');
    });
    register('board:text', () => {
      order.push('text');
    });

    await flushPendingSaves();

    expect(order).toEqual(['text', 'layout']);
  });

  it('forgets a writer once its cleanup runs', async () => {
    const dispose = registerPendingSave({ label: 'note', flush: () => {} });
    expect(pendingSaveCount()).toBe(1);
    dispose();
    expect(pendingSaveCount()).toBe(0);
  });
});
