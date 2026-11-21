import { describe, expect, it } from 'vitest';
import {
  autoReadingStatus,
  isReadingStatus,
  upgradeReadingStatus,
  type ReadingProgress,
} from '../../../src/features/reader/readingStatus';

const idle: ReadingProgress = {
  elapsedMs: 0,
  pagesViewed: 1,
  pageCount: 10,
  lastPageDwellMs: 0,
};

describe('upgradeReadingStatus', () => {
  it('never downgrades', () => {
    expect(upgradeReadingStatus('unread', 'skimming')).toBe('skimming');
    expect(upgradeReadingStatus('skimming', 'read')).toBe('read');
    expect(upgradeReadingStatus('read', 'skimming')).toBe('read');
    expect(upgradeReadingStatus('read', 'unread')).toBe('read');
    expect(upgradeReadingStatus('unread', 'read')).toBe('read');
  });
});

describe('autoReadingStatus', () => {
  it('marks skimming after 20 s with at most 60% of pages viewed', () => {
    expect(autoReadingStatus('unread', { ...idle, elapsedMs: 20_000, pagesViewed: 6 })).toBe(
      'skimming',
    );
    expect(autoReadingStatus('unread', { ...idle, elapsedMs: 19_999, pagesViewed: 1 })).toBe(
      'unread',
    );
  });

  it('does not call it skimming when most pages were viewed', () => {
    expect(autoReadingStatus('unread', { ...idle, elapsedMs: 30_000, pagesViewed: 7 })).toBe(
      'unread',
    );
  });

  it('marks read after the last page has been visible for 5 s', () => {
    expect(
      autoReadingStatus('skimming', {
        ...idle,
        elapsedMs: 30_000,
        pagesViewed: 1,
        lastPageDwellMs: 5_000,
      }),
    ).toBe('read');
    expect(
      autoReadingStatus('skimming', {
        ...idle,
        elapsedMs: 30_000,
        pagesViewed: 1,
        lastPageDwellMs: 4_999,
      }),
    ).toBe('skimming');
  });

  it('never lowers an explicit read status', () => {
    expect(autoReadingStatus('read', { ...idle, elapsedMs: 0, pagesViewed: 0 })).toBe('read');
  });

  it('treats a zero-page document as one page', () => {
    expect(
      autoReadingStatus('unread', {
        ...idle,
        elapsedMs: 0,
        pageCount: 0,
        pagesViewed: 0,
        lastPageDwellMs: 5_000,
      }),
    ).toBe('read');
  });
});

describe('isReadingStatus', () => {
  it('accepts the three statuses and rejects everything else', () => {
    expect(isReadingStatus('unread')).toBe(true);
    expect(isReadingStatus('skimming')).toBe(true);
    expect(isReadingStatus('read')).toBe(true);
    expect(isReadingStatus('reading')).toBe(false);
    expect(isReadingStatus(null)).toBe(false);
  });
});
