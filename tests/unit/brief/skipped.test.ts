import { describe, expect, it } from 'vitest';
import { describeSkipped, type SkippedDescription } from '../../../src/lib/brief/skipped';
import type { BriefSkippedSection } from '../../../src/lib/brief/schema';

const labels = {
  s1: 'Introduction',
  s2: 'Methods',
  s3: 'Results',
  s4: 'Discussion',
  s5: 'Limits',
};

function entry(sectionId: string, code = 'E_BRIEF_SCHEMA'): BriefSkippedSection {
  return { sectionId, code };
}

interface Case {
  name: string;
  entries: BriefSkippedSection[];
  expected: SkippedDescription;
  labelsOverride?: Readonly<Record<string, string>>;
}

const cases: Case[] = [
  {
    name: 'nothing dropped',
    entries: [],
    expected: { count: 0, line: '', names: [] },
  },
  {
    name: 'one named section says the brief has no claims from it',
    entries: [entry('s2')],
    expected: {
      count: 1,
      line: 'Methods could not be summarised; this brief has no claims from it.',
      names: ['Methods'],
    },
  },
  {
    name: 'one section without a label falls back to its id',
    entries: [entry('s9')],
    expected: {
      count: 1,
      line: 's9 could not be summarised; this brief has no claims from it.',
      names: ['s9'],
    },
  },
  {
    name: 'three sections are all named, with no remainder',
    entries: [entry('s1'), entry('s2'), entry('s3')],
    expected: {
      count: 3,
      line: '3 sections could not be summarised: Introduction, Methods, Results.',
      names: ['Introduction', 'Methods', 'Results'],
    },
  },
  {
    name: 'four sections keep three names and count the rest',
    entries: [entry('s1'), entry('s2'), entry('s3'), entry('s4')],
    expected: {
      count: 4,
      line: '4 sections could not be summarised: Introduction, Methods, Results and 1 more.',
      names: ['Introduction', 'Methods', 'Results'],
    },
  },
  {
    name: 'unlabelled sections fall back to ids in the several form',
    entries: [entry('s8'), entry('s9'), entry('s7'), entry('s6'), entry('s5')],
    expected: {
      count: 5,
      line: '5 sections could not be summarised: s8, s9, s7 and 2 more.',
      names: ['s8', 's9', 's7'],
    },
  },
  {
    name: 'a blank label is ignored',
    entries: [entry('s1')],
    labelsOverride: { s1: '   ' },
    expected: {
      count: 1,
      line: 's1 could not be summarised; this brief has no claims from it.',
      names: ['s1'],
    },
  },
];

describe('describeSkipped', () => {
  it.each(cases)('$name', ({ entries, expected, labelsOverride }) => {
    expect(describeSkipped(entries, labelsOverride ?? labels)).toEqual(expected);
  });
});
