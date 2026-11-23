import { describe, expect, it } from 'vitest';
import {
  describeTruncation,
  type TruncationDescription,
  type TruncationEntry,
} from '../../../src/lib/brief/truncation';

const labels = { s1: 'Introduction', s2: 'Methods', s3: 'Results', s4: 'Discussion', s5: 'Limits' };

function entry(sectionId: string, charsSent: number, charsTotal: number): TruncationEntry {
  return { sectionId, charsSent, charsTotal };
}

interface Case {
  name: string;
  entries: TruncationEntry[];
  expected: TruncationDescription;
  labelsOverride?: Readonly<Record<string, string>>;
}

const cases: Case[] = [
  {
    name: 'nothing cut',
    entries: [],
    expected: { count: 0, line: '', names: [] },
  },
  {
    name: 'one named section carries both counts',
    entries: [entry('s1', 12_000, 30_000)],
    expected: {
      count: 1,
      line: 'Introduction was cut: 12000 of 30000 characters sent.',
      names: ['Introduction'],
    },
  },
  {
    name: 'one section without a label falls back to its id',
    entries: [entry('s9', 100, 500)],
    expected: {
      count: 1,
      line: 's9 was cut: 100 of 500 characters sent.',
      names: ['s9'],
    },
  },
  {
    name: 'three sections are all named, with no remainder',
    entries: [entry('s1', 10, 20), entry('s2', 10, 20), entry('s3', 10, 20)],
    expected: {
      count: 3,
      line: '3 sections were cut: Introduction, Methods, Results.',
      names: ['Introduction', 'Methods', 'Results'],
    },
  },
  {
    name: 'four sections keep three names and count the rest',
    entries: [entry('s1', 10, 20), entry('s2', 10, 20), entry('s3', 10, 20), entry('s4', 10, 20)],
    expected: {
      count: 4,
      line: '4 sections were cut: Introduction, Methods, Results and 1 more.',
      names: ['Introduction', 'Methods', 'Results'],
    },
  },
  {
    name: 'unlabelled sections fall back to ids in the several form',
    entries: [
      entry('s8', 10, 20),
      entry('s9', 10, 20),
      entry('s7', 10, 20),
      entry('s6', 10, 20),
      entry('s5', 10, 20),
    ],
    expected: {
      count: 5,
      line: '5 sections were cut: s8, s9, s7 and 2 more.',
      names: ['s8', 's9', 's7'],
    },
  },
  {
    name: 'a blank label is ignored',
    entries: [entry('s1', 10, 20)],
    labelsOverride: { s1: '   ' },
    expected: { count: 1, line: 's1 was cut: 10 of 20 characters sent.', names: ['s1'] },
  },
];

describe('describeTruncation', () => {
  it.each(cases)('$name', ({ entries, expected, labelsOverride }) => {
    expect(describeTruncation(entries, labelsOverride ?? labels)).toEqual(expected);
  });
});
