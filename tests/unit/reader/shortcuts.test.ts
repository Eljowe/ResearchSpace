import { describe, expect, it } from 'vitest';
import {
  READER_SHORTCUTS,
  claimStep,
  isInteractiveTarget,
  shouldIgnoreShortcut,
} from '../../../src/features/reader/shortcuts';

describe('claimStep', () => {
  const cases: Array<{
    label: string;
    current: number;
    key: 'j' | 'k';
    length: number;
    expected: number;
  }> = [
    { label: 'j moves forward', current: 0, key: 'j', length: 3, expected: 1 },
    { label: 'k moves back', current: 1, key: 'k', length: 3, expected: 0 },
    { label: 'j wraps at the end', current: 2, key: 'j', length: 3, expected: 0 },
    { label: 'k wraps at the start', current: 0, key: 'k', length: 3, expected: 2 },
    {
      label: 'j starts at the first claim when none is active',
      current: -1,
      key: 'j',
      length: 3,
      expected: 0,
    },
    {
      label: 'k starts at the last claim when none is active',
      current: -1,
      key: 'k',
      length: 3,
      expected: 2,
    },
    {
      label: 'a stale index starts at the first claim for j',
      current: 7,
      key: 'j',
      length: 3,
      expected: 0,
    },
    {
      label: 'a stale index starts at the last claim for k',
      current: 7,
      key: 'k',
      length: 3,
      expected: 2,
    },
    { label: 'j stays on the only claim', current: 0, key: 'j', length: 1, expected: 0 },
    { label: 'k stays on the only claim', current: 0, key: 'k', length: 1, expected: 0 },
    { label: 'an empty brief has no step', current: 0, key: 'j', length: 0, expected: -1 },
  ];

  it.each(cases)('$label', ({ current, key, length, expected }) => {
    expect(claimStep(current, key, length)).toBe(expected);
  });
});

describe('shouldIgnoreShortcut', () => {
  const cases: Array<{ label: string; target: unknown; expected: boolean }> = [
    { label: 'a missing target is not a field', target: null, expected: false },
    { label: 'a window-like target is not a field', target: undefined, expected: false },
    { label: 'a bare string is not a field', target: 'INPUT', expected: false },
    { label: 'an input is a field', target: { tagName: 'INPUT' }, expected: true },
    { label: 'a textarea is a field', target: { tagName: 'TEXTAREA' }, expected: true },
    { label: 'a select is a field', target: { tagName: 'SELECT' }, expected: true },
    { label: 'a lowercase tag still counts', target: { tagName: 'textarea' }, expected: true },
    {
      label: 'a contenteditable div is a field',
      target: { tagName: 'DIV', isContentEditable: true },
      expected: true,
    },
    {
      label: 'a plain div is not a field',
      target: { tagName: 'DIV', isContentEditable: false },
      expected: false,
    },
    { label: 'a button is not a field', target: { tagName: 'BUTTON' }, expected: false },
    { label: 'a non-string tag is not a field', target: { tagName: 42 }, expected: false },
  ];

  it.each(cases)('$label', ({ target, expected }) => {
    expect(shouldIgnoreShortcut(target)).toBe(expected);
  });
});

describe('READER_SHORTCUTS', () => {
  it('prints each key combination once', () => {
    const keys = READER_SHORTCUTS.map((shortcut) => shortcut.keys);
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys).toEqual(['j / k', 'Enter', 'b', 'm', 'n', '/', 'Ctrl+F', 'Tab', '0', '?', 'Esc']);
  });
});

describe('isInteractiveTarget', () => {
  const roleElement = (role: string) => ({ tagName: 'SPAN', getAttribute: () => role });

  const cases: Array<{ label: string; target: unknown; expected: boolean }> = [
    { label: 'a missing target is not interactive', target: null, expected: false },
    { label: 'a bare string is not interactive', target: 'BUTTON', expected: false },
    { label: 'a button handles Enter itself', target: { tagName: 'BUTTON' }, expected: true },
    { label: 'a lowercase button counts', target: { tagName: 'button' }, expected: true },
    { label: 'a link handles Enter itself', target: { tagName: 'A' }, expected: true },
    { label: 'a summary handles Enter itself', target: { tagName: 'SUMMARY' }, expected: true },
    {
      label: 'an interactive role counts',
      target: roleElement('button'),
      expected: true,
    },
    { label: 'a link role counts', target: roleElement('link'), expected: true },
    {
      label: 'a plain span with no role is not interactive',
      target: roleElement('presentation'),
      expected: false,
    },
    {
      label: 'an element without getAttribute falls back to its tag',
      target: { tagName: 'DIV' },
      expected: false,
    },
    {
      label: 'a contenteditable region is interactive',
      target: { tagName: 'DIV', isContentEditable: true },
      expected: true,
    },
  ];

  it.each(cases)('$label', ({ target, expected }) => {
    expect(isInteractiveTarget(target)).toBe(expected);
  });
});
