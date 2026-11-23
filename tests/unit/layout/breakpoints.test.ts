import { describe, expect, it } from 'vitest';
import {
  READER_BREAKPOINTS,
  SHELL_BREAKPOINTS,
  shellModeFor,
  type ShellMode,
} from '../../../src/lib/layout/breakpoints';
import { AUXILIARY_PANE_BREAKPOINT } from '../../../src/features/reader/paneLayout';

describe('shellModeFor', () => {
  const cases: { label: string; width: number; expected: ShellMode }[] = [
    { label: 'is full from 1100 up', width: 1100, expected: 'full' },
    { label: 'is full on a wide window', width: 1440, expected: 'full' },
    { label: 'is compact one pixel below full', width: 1099, expected: 'compact' },
    { label: 'is compact at its floor', width: 900, expected: 'compact' },
    { label: 'is narrow one pixel below compact', width: 899, expected: 'narrow' },
    { label: 'is narrow at its floor', width: 720, expected: 'narrow' },
    { label: 'is tight one pixel below narrow', width: 719, expected: 'tight' },
    { label: 'is tight at the supported minimum', width: 640, expected: 'tight' },
    { label: 'is tight below the supported minimum', width: 639, expected: 'tight' },
    { label: 'is tight at a phone width', width: 320, expected: 'tight' },
    { label: 'is tight for zero', width: 0, expected: 'tight' },
    { label: 'is tight for a negative width', width: -1, expected: 'tight' },
    { label: 'is tight when the width is missing', width: Number.NaN, expected: 'tight' },
    { label: 'is tight for positive infinity', width: Number.POSITIVE_INFINITY, expected: 'tight' },
    { label: 'is tight for negative infinity', width: Number.NEGATIVE_INFINITY, expected: 'tight' },
  ];

  it.each(cases)('$label', ({ width, expected }) => {
    expect(shellModeFor(width)).toBe(expected);
  });
});

describe('breakpoint constants', () => {
  it('keeps the shell ladder widest first', () => {
    expect(SHELL_BREAKPOINTS).toEqual({ full: 1100, compact: 900, narrow: 720, tight: 640 });
  });

  it('reserves the reader ladder the reader CSS and paneLayout share', () => {
    expect(READER_BREAKPOINTS).toEqual({ overlay: 900, rails: 1100, auxiliary: 1680 });
    // The reader owns these numbers today; the reserved copy must not drift.
    expect(READER_BREAKPOINTS.auxiliary).toBe(AUXILIARY_PANE_BREAKPOINT);
    expect(READER_BREAKPOINTS.rails).toBe(SHELL_BREAKPOINTS.full);
    expect(READER_BREAKPOINTS.overlay).toBe(SHELL_BREAKPOINTS.compact);
  });
});
