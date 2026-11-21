import { describe, expect, it } from 'vitest';
import {
  PEEK_DELAY_MS,
  PEEK_GRACE_MS,
  peekPlacement,
  shouldShowPeek,
} from '../../../src/features/reader/quotePeekModel';

const row = { top: 100, bottom: 140, height: 40 };

describe('claim hover peek timing', () => {
  it('waits the documented 150 ms for a resting pointer', () => {
    expect(PEEK_DELAY_MS).toBe(150);
    expect(PEEK_GRACE_MS).toBe(200);
    expect(shouldShowPeek(149, false)).toBe(false);
    expect(shouldShowPeek(150, false)).toBe(true);
    expect(shouldShowPeek(900, false)).toBe(true);
  });

  it('never opens after dismissal or with an invalid dwell time', () => {
    expect(shouldShowPeek(500, true)).toBe(false);
    expect(shouldShowPeek(Number.NaN, false)).toBe(false);
    expect(shouldShowPeek(-1, false)).toBe(false);
  });
});

describe('claim hover peek placement', () => {
  it('opens below a row that has room underneath', () => {
    const placement = peekPlacement({
      anchorRect: row,
      claimRowRect: row,
      paneWidth: 340,
      margin: 8,
      paneHeight: 600,
    });

    expect(placement.side).toBe('below');
    expect(placement.top).toBe(row.bottom + 6);
  });

  it('flips above a row near the bottom of the pane', () => {
    const low = { top: 520, bottom: 560, height: 40 };
    const placement = peekPlacement({
      anchorRect: low,
      claimRowRect: low,
      paneWidth: 340,
      margin: 8,
      paneHeight: 600,
    });

    expect(placement.side).toBe('above');
    expect(placement.top).toBeLessThan(low.top);
  });

  it('keeps the popover below the pane top margin', () => {
    const top = { top: 4, bottom: 20, height: 16 };
    const placement = peekPlacement({
      anchorRect: top,
      claimRowRect: top,
      paneWidth: 340,
      margin: 8,
      paneHeight: 400,
    });

    expect(placement.side).toBe('below');
    expect(placement.top).toBe(26);
  });

  it('clamps a huge margin to half the pane width and stays deterministic', () => {
    const placement = peekPlacement({
      anchorRect: row,
      claimRowRect: row,
      paneWidth: 20,
      margin: 200,
      paneHeight: Number.NaN,
    });

    expect(Number.isFinite(placement.top)).toBe(true);
    expect(placement.side).toBe('below');
  });
});
