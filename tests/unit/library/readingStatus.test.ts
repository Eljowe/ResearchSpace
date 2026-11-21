import { describe, expect, it } from 'vitest';
import {
  autoStatus,
  canTransition,
  isReadingStatus,
  READING_STATUS_RANK,
  statusRank,
  type ReadingStatus,
} from '../../../src/lib/readingStatus';

describe('reading status rank', () => {
  it('orders unread < skimming < read', () => {
    expect(READING_STATUS_RANK.unread).toBeLessThan(READING_STATUS_RANK.skimming);
    expect(READING_STATUS_RANK.skimming).toBeLessThan(READING_STATUS_RANK.read);
    expect(statusRank('unread')).toBe(0);
    expect(statusRank('skimming')).toBe(1);
    expect(statusRank('read')).toBe(2);
  });

  it('only accepts the three statuses', () => {
    expect(isReadingStatus('unread')).toBe(true);
    expect(isReadingStatus('skimming')).toBe(true);
    expect(isReadingStatus('read')).toBe(true);
    expect(isReadingStatus('reading')).toBe(false);
    expect(isReadingStatus(null)).toBe(false);
  });
});

describe('canTransition', () => {
  it('allows upgrades and the same status, never a downgrade', () => {
    const cases: Array<[ReadingStatus, ReadingStatus, boolean]> = [
      ['unread', 'unread', true],
      ['unread', 'skimming', true],
      ['unread', 'read', true],
      ['skimming', 'skimming', true],
      ['skimming', 'read', true],
      ['skimming', 'unread', false],
      ['read', 'read', true],
      ['read', 'skimming', false],
      ['read', 'unread', false],
    ];

    for (const [from, to, expected] of cases) {
      expect(canTransition(from, to), `${from} -> ${to}`).toBe(expected);
    }
  });
});

describe('autoStatus', () => {
  it.each([
    {
      label: 'stays unread before 20 s',
      progress: { pagesRead: 1, pageCount: 10, secondsInDoc: 19.999 },
      expected: 'unread' as const,
    },
    {
      label: 'marks skimming after 20 s with at most 60% of pages seen',
      progress: { pagesRead: 6, pageCount: 10, secondsInDoc: 20 },
      expected: 'skimming' as const,
    },
    {
      label: 'does not skim when more than 60% of pages were seen',
      progress: { pagesRead: 7, pageCount: 10, secondsInDoc: 30 },
      expected: 'unread' as const,
    },
    {
      label: 'marks read once every page has been seen for 5 s',
      progress: { pagesRead: 10, pageCount: 10, secondsInDoc: 5 },
      expected: 'read' as const,
    },
    {
      label: 'does not mark read before 5 s',
      progress: { pagesRead: 10, pageCount: 10, secondsInDoc: 4.999 },
      expected: 'unread' as const,
    },
    {
      label: 'treats a zero-page document as one page',
      progress: { pagesRead: 0, pageCount: 0, secondsInDoc: 5 },
      expected: 'read' as const,
    },
    {
      label: 'clamps negative and non-finite input',
      progress: { pagesRead: -3, pageCount: Number.NaN, secondsInDoc: -1 },
      expected: 'unread' as const,
    },
  ])('$label', ({ progress, expected }) => {
    expect(autoStatus(progress)).toBe(expected);
  });
});
