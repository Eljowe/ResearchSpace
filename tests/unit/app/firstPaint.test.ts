import { describe, expect, it } from 'vitest';
import {
  contentPainted,
  waitForFirstContent,
  type FrameScheduler,
} from '../../../src/app/firstPaint';

/**
 * The suite runs in a Node environment (no DOM), so the gate is exercised with
 * minimal element stand-ins: only the members `firstPaint.ts` reads exist.
 */
interface FakeElement {
  firstElementChild: FakeElement | null;
  isConnected: boolean;
  busy: boolean;
  width: number;
  height: number;
  getAttribute(name: string): string | null;
  getBoundingClientRect(): { width: number; height: number };
}

function fakeElement(init: Partial<FakeElement> = {}): FakeElement {
  const el: FakeElement = {
    firstElementChild: null,
    isConnected: true,
    busy: false,
    width: 0,
    height: 0,
    getAttribute: (name) => (el.busy && name === 'aria-busy' ? 'true' : null),
    getBoundingClientRect: () => ({ width: el.width, height: el.height }),
    ...init,
  };
  return el;
}

/** The module only touches the members stubbed above; there is no DOM here. */
function asElement(el: FakeElement | null): Element | null {
  return el as unknown as Element | null;
}

interface FakeClock {
  scheduler: FrameScheduler;
  advance(ms: number): void;
}

/** Deterministic animation frames: queued callbacks run only on `advance`. */
function fakeClock(): FakeClock {
  let now = 0;
  const queue: Array<() => void> = [];

  return {
    scheduler: {
      now: () => now,
      requestFrame: (callback) => {
        queue.push(callback);
        return queue.length;
      },
    },
    advance: (ms) => {
      now += ms;
      const pending = queue.splice(0);
      for (const callback of pending) callback();
    },
  };
}

describe('contentPainted', () => {
  it('is false without an element', () => {
    expect(contentPainted(null)).toBe(false);
  });

  it('is false for an empty element even when it has a box', () => {
    expect(contentPainted(asElement(fakeElement({ width: 640, height: 480 })))).toBe(false);
  });

  it('is false when the child has no painted box', () => {
    const root = fakeElement({ firstElementChild: fakeElement(), width: 0, height: 0 });
    expect(contentPainted(asElement(root))).toBe(false);
  });

  it('is true when a child element sits in a non-zero box', () => {
    const root = fakeElement({ firstElementChild: fakeElement(), width: 640, height: 480 });
    expect(contentPainted(asElement(root))).toBe(true);
  });

  it('is false while the only child is the Suspense loading placeholder', () => {
    const root = fakeElement({
      firstElementChild: fakeElement({ busy: true }),
      width: 640,
      height: 480,
    });
    expect(contentPainted(asElement(root))).toBe(false);
  });
});

describe('waitForFirstContent', () => {
  it('resolves true once the routed content paints', async () => {
    const clock = fakeClock();
    const root = fakeElement({ width: 640, height: 480 });

    const result = waitForFirstContent(asElement(root), 2500, clock.scheduler);
    clock.advance(16);
    expect(contentPainted(asElement(root))).toBe(false);

    root.firstElementChild = fakeElement();
    clock.advance(16);

    await expect(result).resolves.toBe(true);
  });

  it('keeps waiting through the loading placeholder and then resolves true', async () => {
    const clock = fakeClock();
    const placeholder = fakeElement({ busy: true });
    const root = fakeElement({ firstElementChild: placeholder, width: 640, height: 480 });

    const result = waitForFirstContent(asElement(root), 2500, clock.scheduler);
    clock.advance(16);
    clock.advance(16);

    root.firstElementChild = fakeElement();
    clock.advance(16);

    await expect(result).resolves.toBe(true);
  });

  it('resolves false at the timeout when nothing ever paints', async () => {
    const clock = fakeClock();
    const root = fakeElement({ width: 640, height: 480 });

    const result = waitForFirstContent(asElement(root), 100, clock.scheduler);
    clock.advance(120);

    await expect(result).resolves.toBe(false);
  });

  it('resolves false at once when the shell is not there', async () => {
    const clock = fakeClock();
    await expect(waitForFirstContent(null, 100, clock.scheduler)).resolves.toBe(false);
  });
});
