import { describe, expect, it } from 'vitest';
import {
  canRetry,
  displayName,
  failureLabel,
  filingTargetId,
  hasPending,
  importFiledNotice,
  isUrl,
  isWarned,
  nextJob,
  parsePathList,
  parseUrlList,
  planQueue,
  projectFilingProblem,
  queueSummary,
  reduceQueue,
  queueSummaryText,
  statusLabel,
  WARNED_LABEL,
  warningLabel,
  type ImportJob,
  type ImportJobStatus,
} from '../../../src/features/library/importQueueModel';

function job(id: string, status: ImportJobStatus, extra: Partial<ImportJob> = {}): ImportJob {
  return { id, name: id, pathOrUrl: `C:\\papers\\${id}.pdf`, status, ...extra };
}

function statuses(jobs: readonly ImportJob[]): string[] {
  return jobs.map((entry) => `${entry.id}:${entry.status}`);
}

describe('planQueue', () => {
  it('builds queued jobs with deterministic ids', () => {
    const inputs = [
      { pathOrUrl: 'C:\\papers\\attention.pdf', bytes: 1024 },
      { pathOrUrl: 'https://example.test/files/resnet.pdf' },
    ];

    const first = planQueue(inputs);
    const second = planQueue(inputs);

    expect(first).toEqual(second);
    expect(first.map((entry) => entry.status)).toEqual(['queued', 'queued']);
    expect(first[0]?.name).toBe('attention.pdf');
    expect(first[0]?.bytes).toBe(1024);
    expect(first[1]?.name).toBe('resnet.pdf');
    expect(first[0]?.id).not.toBe(first[1]?.id);
  });

  it('drops blank values and keeps duplicate values distinct by position', () => {
    const jobs = planQueue([
      { pathOrUrl: '  ' },
      { pathOrUrl: 'C:\\papers\\same.pdf' },
      { pathOrUrl: 'C:\\papers\\same.pdf' },
    ]);

    expect(jobs).toHaveLength(2);
    expect(jobs[0]?.id).not.toBe(jobs[1]?.id);
  });

  it('prefers a supplied name and falls back for an empty one', () => {
    const jobs = planQueue([
      { pathOrUrl: 'C:\\papers\\a.pdf', name: 'Attention Is All You Need' },
      { pathOrUrl: 'C:\\papers\\b.pdf', name: '   ' },
    ]);

    expect(jobs[0]?.name).toBe('Attention Is All You Need');
    expect(jobs[1]?.name).toBe('b.pdf');
  });

  it('numbers ids from the counter so a second add cannot collide', () => {
    const first = planQueue([{ pathOrUrl: 'C:\\papers\\same.pdf' }]);
    const second = planQueue([{ pathOrUrl: 'C:\\papers\\same.pdf' }], first.length);

    expect(first[0]?.id).toMatch(/^q0-/);
    expect(second[0]?.id).toMatch(/^q1-/);
    expect(second[0]?.id).not.toBe(first[0]?.id);
  });

  it('keeps the target project on each job', () => {
    const jobs = planQueue([
      { pathOrUrl: 'C:\\papers\\a.pdf', targetProjectId: 'project-a' },
      { pathOrUrl: 'C:\\papers\\b.pdf', targetProjectId: null },
      { pathOrUrl: 'C:\\papers\\c.pdf' },
    ]);

    expect(jobs[0]?.targetProjectId).toBe('project-a');
    expect(jobs[1]?.targetProjectId).toBeUndefined();
    expect(jobs[2]?.targetProjectId).toBeUndefined();
  });
});

describe('displayName', () => {
  it.each([
    ['a Windows path', 'C:\\Papers\\Attention.pdf', 'Attention.pdf'],
    ['a POSIX path', '/home/me/papers/resnet.pdf', 'resnet.pdf'],
    ['a trailing separator', 'C:\\Papers\\', 'Papers'],
    ['a URL', 'https://example.test/files/attention.pdf?x=1#top', 'attention.pdf'],
    ['a URL with no path', 'https://example.test', 'example.test'],
    ['blank', '   ', 'Untitled'],
  ])('names %s', (_label, input, expected) => {
    expect(displayName(input)).toBe(expected);
  });
});

describe('reduceQueue transitions', () => {
  it('starts one job at a time and ignores a second start', () => {
    const jobs = [job('a', 'queued'), job('b', 'queued')];

    const started = reduceQueue(jobs, { type: 'start', jobId: 'a' });
    expect(statuses(started)).toEqual(['a:working', 'b:queued']);

    const second = reduceQueue(started, { type: 'start', jobId: 'b' });
    expect(statuses(second)).toEqual(['a:working', 'b:queued']);
  });

  it('records an outcome only for the working job and clears a prior error', () => {
    const jobs = [job('a', 'working'), job('b', 'queued')];

    const imported = reduceQueue(jobs, { type: 'imported', jobId: 'a', sourceId: 'src-1' });
    expect(imported[0]).toMatchObject({ status: 'imported', sourceId: 'src-1' });

    const ignored = reduceQueue(imported, { type: 'duplicate', jobId: 'b', sourceId: 'src-2' });
    expect(ignored[1]?.status).toBe('queued');
  });

  it('keeps each terminal status separate', () => {
    let jobs: ImportJob[] = [job('a', 'queued'), job('b', 'queued'), job('c', 'queued')];

    jobs = reduceQueue(jobs, { type: 'start', jobId: 'a' });
    jobs = reduceQueue(jobs, { type: 'duplicate', jobId: 'a', sourceId: 'src-1' });
    jobs = reduceQueue(jobs, { type: 'start', jobId: 'b' });
    jobs = reduceQueue(jobs, { type: 'linked', jobId: 'b', sourceId: 'src-2' });
    jobs = reduceQueue(jobs, { type: 'start', jobId: 'c' });
    jobs = reduceQueue(jobs, { type: 'failed', jobId: 'c', errorCode: 'E_PDF_CORRUPT' });

    expect(statuses(jobs)).toEqual(['a:duplicate', 'b:linked', 'c:failed']);
    expect(jobs[2]?.errorCode).toBe('E_PDF_CORRUPT');
  });

  it('retries a failure back to queued and clears the error', () => {
    const failed = [
      job('a', 'failed', { errorCode: 'E_IO' }),
      job('b', 'imported', { sourceId: 'x' }),
    ];

    const retried = reduceQueue(failed, { type: 'retry', jobId: 'a' });

    expect(statuses(retried)).toEqual(['a:queued', 'b:imported']);
    expect(retried[0]?.errorCode).toBeUndefined();
    expect(retried[0]?.sourceId).toBeUndefined();
    expect(retried[0] === undefined ? true : canRetry(retried[0])).toBe(false);
  });

  it('keeps the captured target project through every transition', () => {
    let jobs: ImportJob[] = [job('a', 'queued', { targetProjectId: 'project-a' })];

    jobs = reduceQueue(jobs, { type: 'start', jobId: 'a' });
    expect(jobs[0]?.targetProjectId).toBe('project-a');
    jobs = reduceQueue(jobs, { type: 'failed', jobId: 'a', errorCode: 'E_IO' });
    expect(jobs[0]?.targetProjectId).toBe('project-a');
    jobs = reduceQueue(jobs, { type: 'retry', jobId: 'a' });
    expect(jobs[0]?.targetProjectId).toBe('project-a');

    jobs = reduceQueue(jobs, { type: 'start', jobId: 'a' });
    jobs = reduceQueue(jobs, { type: 'imported', jobId: 'a', sourceId: 'src-1' });
    expect(jobs[0]?.targetProjectId).toBe('project-a');
    expect(jobs[0]?.sourceId).toBe('src-1');
  });

  it('ignores retry and outcome events for the wrong status', () => {
    const jobs = [job('a', 'queued'), job('b', 'imported', { sourceId: 'x' })];

    expect(statuses(reduceQueue(jobs, { type: 'retry', jobId: 'b' }))).toEqual([
      'a:queued',
      'b:imported',
    ]);
    expect(statuses(reduceQueue(jobs, { type: 'failed', jobId: 'a', errorCode: 'E_IO' }))).toEqual([
      'a:queued',
      'b:imported',
    ]);
  });
});

describe('cancel semantics', () => {
  it('drops queued rows, keeps completed rows, and lets the in-flight job finish', () => {
    const jobs = [
      job('done', 'imported', { sourceId: 'src-1' }),
      job('working', 'working'),
      job('next', 'queued'),
      job('after', 'queued'),
      job('broken', 'failed', { errorCode: 'E_IO' }),
    ];

    const cancelled = reduceQueue(jobs, { type: 'cancel' });

    expect(statuses(cancelled)).toEqual(['done:imported', 'working:working', 'broken:failed']);
    expect(cancelled.some((entry) => entry.status === 'queued')).toBe(false);

    const finished = reduceQueue(cancelled, {
      type: 'imported',
      jobId: 'working',
      sourceId: 'src-2',
    });
    expect(statuses(finished)).toEqual(['done:imported', 'working:imported', 'broken:failed']);
    expect(finished[1]?.sourceId).toBe('src-2');
  });

  it('cancelling before anything starts leaves an empty queue', () => {
    const cancelled = reduceQueue([job('a', 'queued'), job('b', 'queued')], { type: 'cancel' });
    expect(cancelled).toEqual([]);
    expect(hasPending(cancelled)).toBe(false);
  });

  it('never leaves two working rows across a cancel and a retry', () => {
    let jobs = [job('a', 'working'), job('b', 'failed', { errorCode: 'E_IO' }), job('c', 'queued')];
    jobs = reduceQueue(jobs, { type: 'cancel' });
    jobs = reduceQueue(jobs, { type: 'retry', jobId: 'b' });

    expect(jobs.filter((entry) => entry.status === 'working')).toHaveLength(1);
    // The retried job waits until the in-flight one settles.
    expect(statuses(reduceQueue(jobs, { type: 'start', jobId: 'b' }))).toEqual([
      'a:working',
      'b:queued',
    ]);
  });
});

describe('warned reason', () => {
  it.each([
    ['imported', true],
    ['duplicate', false],
    ['working', false],
    ['failed', false],
    ['queued', false],
  ] as const)('sets the chip only for an imported job, not %s', (status, applies) => {
    const target = status === 'failed' ? job('a', status) : job('a', status, { sourceId: 'src-1' });

    const warned = reduceQueue([target], { type: 'warned', jobId: 'a', reason: 'scanned' });
    const row = warned[0];

    expect(row?.warning).toBe(applies ? 'scanned' : undefined);
    expect(row === undefined ? false : isWarned(row)).toBe(applies);
  });

  it('keeps the outcome and adds the chip to the imported row', () => {
    let jobs: ImportJob[] = [job('a', 'queued')];
    jobs = reduceQueue(jobs, { type: 'start', jobId: 'a' });
    jobs = reduceQueue(jobs, { type: 'imported', jobId: 'a', sourceId: 'src-1' });
    jobs = reduceQueue(jobs, { type: 'warned', jobId: 'a', reason: 'scanned' });

    expect(jobs[0]).toMatchObject({
      status: 'imported',
      sourceId: 'src-1',
      warning: 'scanned',
    });
  });

  it('does not warn a duplicate, which was never text-checked', () => {
    const jobs = [job('a', 'duplicate', { sourceId: 'src-1' })];
    expect(reduceQueue(jobs, { type: 'warned', jobId: 'a', reason: 'scanned' })).toEqual(jobs);
  });

  it('labels the chip with the shared OCR and large-document text', () => {
    expect(WARNED_LABEL).toBe('likely scanned - no text layer');
    expect(warningLabel('scanned')).toBe(WARNED_LABEL);
    expect(warningLabel('large')).toContain('800 pages');
    expect(isWarned(job('a', 'imported'))).toBe(false);
  });

  it('clears the warning when the row is retried', () => {
    const failed = [job('a', 'failed', { errorCode: 'E_IO', warning: 'scanned' })];
    const retried = reduceQueue(failed, { type: 'retry', jobId: 'a' });

    expect(retried[0]?.status).toBe('queued');
    expect(retried[0]?.warning).toBeUndefined();
    const row = retried[0];
    expect(row === undefined ? true : isWarned(row)).toBe(false);
  });
});

describe('queueSummary', () => {
  it('counts each status and the finished total', () => {
    const jobs = [
      job('a', 'imported'),
      job('b', 'imported'),
      job('c', 'imported'),
      job('d', 'duplicate'),
      job('e', 'failed'),
      job('f', 'working'),
      job('g', 'queued'),
    ];

    expect(queueSummary(jobs)).toEqual({
      total: 7,
      queued: 1,
      working: 1,
      imported: 3,
      duplicate: 1,
      linked: 0,
      failed: 1,
      finished: 5,
    });
    expect(queueSummaryText(jobs)).toBe('3 imported, 1 duplicate, 1 failed, 1 importing, 1 queued');
  });

  it('is empty for an empty queue', () => {
    expect(queueSummary([])).toEqual({
      total: 0,
      queued: 0,
      working: 0,
      imported: 0,
      duplicate: 0,
      linked: 0,
      failed: 0,
      finished: 0,
    });
    expect(queueSummaryText([])).toBe('');
  });

  it('pluralises duplicates', () => {
    const jobs = [job('a', 'duplicate'), job('b', 'duplicate')];
    expect(queueSummaryText(jobs)).toBe('2 duplicates');
  });
});

describe('queue helpers', () => {
  it('finds the next queued job and reports pending work', () => {
    const jobs = [job('a', 'imported'), job('b', 'queued'), job('c', 'queued')];
    expect(nextJob(jobs)?.id).toBe('b');
    expect(nextJob([job('a', 'imported')])).toBeUndefined();
    expect(hasPending(jobs)).toBe(true);
    expect(hasPending([job('a', 'failed')])).toBe(false);
  });

  it('labels statuses and failures for the row chips', () => {
    expect(statusLabel('working')).toBe('Importing…');
    expect(statusLabel('duplicate')).toBe('Duplicate');
    expect(failureLabel('E_PDF_CORRUPT')).toBe('Not a readable PDF');
    expect(failureLabel('E_SOMETHING_NEW')).toBe('E_SOMETHING_NEW');
    expect(failureLabel(undefined)).toBe('Import failed');
  });

  it('turns a project filing failure into a notice that keeps the import', () => {
    expect(projectFilingProblem('attention.pdf', 'Thesis', 'E_VALIDATION')).toBe(
      'attention.pdf imported, but it could not be added to Thesis (E_VALIDATION). Add it to the project from the library.',
    );
  });

  it.each([
    ['an explicit No project', 'proj-a', 'none', null],
    ['No project with no active project', null, 'none', null],
    ['the active project when the choice is blank', 'proj-a', '', 'proj-a'],
    ['no project when both are blank', null, '', null],
    ['a padded project id', 'proj-a', '  proj-b  ', 'proj-b'],
    ['a chosen id with no active project', null, 'proj-b', 'proj-b'],
    ['no project from a blank active id', '   ', 'none', null],
  ])('resolves %s', (_label, activeProjectId, chosen, expected) => {
    expect(filingTargetId(activeProjectId, chosen)).toBe(expected);
  });

  it.each([
    [
      'a named project',
      'Attention Is All You Need',
      'Thesis',
      'Imported “Attention Is All You Need” into “Thesis”.',
    ],
    ['no project', 'Attention Is All You Need', null, 'Imported “Attention Is All You Need”.'],
  ])('writes the import notice for %s', (_label, title, projectName, expected) => {
    expect(importFiledNotice(title, projectName)).toBe(expected);
  });

  it('recognises only https URLs as URL jobs', () => {
    expect(isUrl('https://example.test/a.pdf')).toBe(true);
    expect(isUrl('HTTPS://EXAMPLE.TEST/a.pdf')).toBe(true);
    expect(isUrl('http://example.test/a.pdf')).toBe(false);
    expect(isUrl('C:\\papers\\a.pdf')).toBe(false);
  });
});

describe('field parsing', () => {
  it('splits the path field into absolute paths and invalid lines', () => {
    const parsed = parsePathList(
      [
        'C:\\papers\\a.pdf',
        '',
        '  ',
        'papers/b.pdf',
        '/home/me/c.pdf',
        'https://x.test/d.pdf',
      ].join('\n'),
    );

    expect(parsed.paths).toEqual(['C:\\papers\\a.pdf', '/home/me/c.pdf']);
    expect(parsed.invalid).toEqual(['papers/b.pdf', 'https://x.test/d.pdf']);
  });

  it('splits the URL field on whitespace and commas', () => {
    const parsed = parseUrlList(
      'https://a.test/1.pdf, https://b.test/2.pdf\nhttp://c.test/3.pdf nope',
    );

    expect(parsed.urls).toEqual(['https://a.test/1.pdf', 'https://b.test/2.pdf']);
    expect(parsed.invalid).toEqual(['http://c.test/3.pdf', 'nope']);
  });
});
