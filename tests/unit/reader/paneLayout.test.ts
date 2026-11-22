import { describe, expect, it } from 'vitest';
import {
  AUXILIARY_PANE_BREAKPOINT,
  fitAuxiliaryPanes,
  type ReaderAuxiliaryPanes,
} from '../../../src/features/reader/paneLayout';

describe('fitAuxiliaryPanes', () => {
  const cases: {
    label: string;
    panes: ReaderAuxiliaryPanes;
    width: number;
    justOpened: 'brief' | 'notes' | null;
    expected: ReaderAuxiliaryPanes;
  }[] = [
    {
      label: 'keeps both panes open from the breakpoint up',
      panes: { brief: true, notes: true },
      width: AUXILIARY_PANE_BREAKPOINT,
      justOpened: null,
      expected: { brief: true, notes: true },
    },
    {
      label: 'keeps both panes open on a wide window',
      panes: { brief: true, notes: true },
      width: 1920,
      justOpened: 'notes',
      expected: { brief: true, notes: true },
    },
    {
      label: 'keeps the just-opened brief below the breakpoint',
      panes: { brief: true, notes: true },
      width: 1440,
      justOpened: 'brief',
      expected: { brief: true, notes: false },
    },
    {
      label: 'keeps the just-opened notes below the breakpoint',
      panes: { brief: true, notes: true },
      width: 1440,
      justOpened: 'notes',
      expected: { brief: false, notes: true },
    },
    {
      label: 'drops the brief when a resize leaves both open',
      panes: { brief: true, notes: true },
      width: 1440,
      justOpened: null,
      expected: { brief: false, notes: true },
    },
    {
      label: 'trims one pane one pixel below the breakpoint',
      panes: { brief: true, notes: true },
      width: AUXILIARY_PANE_BREAKPOINT - 1,
      justOpened: 'notes',
      expected: { brief: false, notes: true },
    },
    {
      label: 'leaves a lone brief open',
      panes: { brief: true, notes: false },
      width: 1100,
      justOpened: null,
      expected: { brief: true, notes: false },
    },
    {
      label: 'leaves lone notes open',
      panes: { brief: false, notes: true },
      width: 1100,
      justOpened: 'notes',
      expected: { brief: false, notes: true },
    },
    {
      label: 'leaves both closed alone',
      panes: { brief: false, notes: false },
      width: 1100,
      justOpened: null,
      expected: { brief: false, notes: false },
    },
    {
      label: 'treats an unknown width as wide',
      panes: { brief: true, notes: true },
      width: Number.POSITIVE_INFINITY,
      justOpened: null,
      expected: { brief: true, notes: true },
    },
  ];

  it.each(cases)('$label', ({ panes, width, justOpened, expected }) => {
    expect(fitAuxiliaryPanes(panes, width, justOpened)).toEqual(expected);
  });
});
