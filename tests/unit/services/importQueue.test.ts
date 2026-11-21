/**
 * Import queue regressions found while proving the import dialog end to end.
 *
 * These live beside the queue rather than in `tests/integration/importQueue.test.ts`
 * because every case is one module with injected seams:
 *
 * - a batch with more than one browser file kept only the first one's bytes, so
 *   the second job fell back to the desktop path with a file name as a path;
 * - a second `add` re-planned ids from `q0`, so repeated adds collided;
 * - a retried failure had already dropped the picked bytes;
 * - disposing the queue (the dialog's real unmount) must still let the
 *   in-flight job finish and report, so closing the dialog never loses a result.
 */

import { describe, expect, it } from 'vitest';
import type { PickedFile } from '../../../src/services/store';
import { createImportQueue } from '../../../src/services/importQueue';
import type { ImportResult } from '../../../src/services/contracts';
import type { ImportJob } from '../../../src/features/library/importQueueModel';

function pickedFile(name: string, size = 8): PickedFile {
  return {
    name,
    size,
    mimeType: 'application/pdf',
    bytes: Uint8Array.from([0x25, 0x50, 0x44, 0x46, 0, 0, 0, 0]),
    lastModified: 0,
  };
}

function flush(): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

function statuses(jobs: readonly ImportJob[]): string[] {
  return jobs.map((job) => `${job.name}:${job.status}`);
}

/** No pdf.js and no IPC in these tests; the warning is covered elsewhere. */
const noDensity = (): Promise<undefined> => Promise.resolve(undefined);

describe('browser file batches', () => {
  it('runs every file in one batch through the browser path, not the desktop one', async () => {
    const seen: string[] = [];
    const desktopPaths: string[] = [];
    const queue = createImportQueue({
      importPdf: (path) => {
        desktopPaths.push(path);
        return Promise.resolve({ status: 'imported', sourceId: 'src-desktop' });
      },
      importBrowserFile: (file) => {
        seen.push(file.name);
        return Promise.resolve({ status: 'imported', sourceId: `src-${seen.length}` });
      },
      checkDensity: noDensity,
    });

    queue.addBrowserFiles([pickedFile('first.pdf'), pickedFile('second.pdf')]);
    await flush();

    expect(seen).toEqual(['first.pdf', 'second.pdf']);
    expect(desktopPaths).toEqual([]);
    expect(statuses(queue.snapshot())).toEqual(['first.pdf:imported', 'second.pdf:imported']);
  });

  it('keeps the picked bytes of a failed job so Retry re-runs the browser path', async () => {
    const seen: string[] = [];
    const desktopPaths: string[] = [];
    let attempts = 0;
    const queue = createImportQueue({
      importPdf: (path) => {
        desktopPaths.push(path);
        return Promise.resolve({ status: 'imported', sourceId: 'src-desktop' });
      },
      importBrowserFile: (file) => {
        attempts += 1;
        seen.push(file.name);
        if (attempts === 1) return Promise.reject(new Error('read failed'));
        return Promise.resolve({ status: 'imported', sourceId: 'src-retried' });
      },
      checkDensity: noDensity,
    });

    queue.addBrowserFiles([pickedFile('broken.pdf')]);
    await flush();
    expect(statuses(queue.snapshot())).toEqual(['broken.pdf:failed']);

    const job = queue.snapshot()[0];
    expect(job).toBeDefined();
    queue.retry(job?.id ?? 'missing');
    await flush();

    expect(seen).toEqual(['broken.pdf', 'broken.pdf']);
    expect(desktopPaths).toEqual([]);
    expect(statuses(queue.snapshot())).toEqual(['broken.pdf:imported']);
  });
});

describe('repeated adds', () => {
  it('gives a second add distinct ids instead of re-planning from q0', async () => {
    const seen: string[] = [];
    const queue = createImportQueue({
      importPdf: () => Promise.reject(new Error('the desktop path must not run')),
      importBrowserFile: (file) => {
        seen.push(file.name);
        return Promise.resolve({ status: 'imported', sourceId: `src-${seen.length}` });
      },
      checkDensity: noDensity,
    });

    queue.addBrowserFiles([pickedFile('same.pdf')]);
    await flush();
    queue.addBrowserFiles([pickedFile('same.pdf')]);
    await flush();

    const ids = queue.snapshot().map((job) => job.id);
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(2);
    expect(seen).toEqual(['same.pdf', 'same.pdf']);
    expect(statuses(queue.snapshot())).toEqual(['same.pdf:imported', 'same.pdf:imported']);
  });
});

describe('id allocation after cancel', () => {
  it('does not reuse the id of a row that was cancelled', async () => {
    const gate = deferred<ImportResult>();
    const queue = createImportQueue({
      importPdf: () => gate.promise,
      checkDensity: noDensity,
    });

    queue.addPaths(['C:\\papers\\slow.pdf']);
    await flush();
    queue.addPaths(['C:\\papers\\again.pdf']);
    const cancelled = queue.snapshot()[1];
    expect(cancelled?.id).toBeDefined();

    queue.cancel();
    queue.addPaths(['C:\\papers\\again.pdf']);
    const readded = queue.snapshot()[1];

    // `jobs.length` was 1 after the cancel, so the length-based plan would have
    // regenerated the cancelled row's exact id.
    expect(readded?.id).not.toBe(cancelled?.id);

    gate.resolve({ status: 'imported', sourceId: 'src-slow' });
    await flush();
  });
});

describe('project target capture', () => {
  it('keeps each batch target on its jobs after a later batch chooses another', async () => {
    const gate = deferred<ImportResult>();
    const calls: string[] = [];
    const queue = createImportQueue({
      importPdf: (path) => {
        calls.push(path);
        return calls.length === 1
          ? gate.promise
          : Promise.resolve({ status: 'imported', sourceId: 'src-second' });
      },
      checkDensity: noDensity,
    });

    queue.addPaths(['C:\\papers\\first.pdf'], 'project-a');
    await flush();
    queue.addPaths(['C:\\papers\\second.pdf'], 'project-b');

    expect(queue.snapshot().map((job) => [job.name, job.targetProjectId])).toEqual([
      ['first.pdf', 'project-a'],
      ['second.pdf', 'project-b'],
    ]);

    gate.resolve({ status: 'imported', sourceId: 'src-first' });
    await flush();

    // Settling must not lose the target that was captured at add time.
    expect(queue.snapshot().map((job) => [job.status, job.targetProjectId])).toEqual([
      ['imported', 'project-a'],
      ['imported', 'project-b'],
    ]);
  });

  it('keeps the target when a failed job is retried', async () => {
    let attempts = 0;
    const queue = createImportQueue({
      importPdf: () => {
        attempts += 1;
        if (attempts === 1) return Promise.reject(new Error('disk full'));
        return Promise.resolve({ status: 'imported', sourceId: 'src-retried' });
      },
      checkDensity: noDensity,
    });

    queue.addPaths(['C:\\papers\\retry.pdf'], 'project-a');
    await flush();
    expect(queue.snapshot()[0]?.targetProjectId).toBe('project-a');

    queue.retry(queue.snapshot()[0]?.id ?? 'missing');
    await flush();

    expect(queue.snapshot()[0]?.status).toBe('imported');
    expect(queue.snapshot()[0]?.targetProjectId).toBe('project-a');
  });
});

describe('dispose during an import', () => {
  it('lets the in-flight job finish and report while queued jobs never start', async () => {
    const gate = deferred<ImportResult>();
    const finished: string[] = [];
    const started: string[] = [];
    const queue = createImportQueue({
      importPdf: () => Promise.reject(new Error('the desktop path must not run')),
      importBrowserFile: (file) => {
        started.push(file.name);
        return started.length === 1
          ? gate.promise
          : Promise.resolve({
              status: 'imported',
              sourceId: 'src-queued',
            });
      },
      checkDensity: noDensity,
      onFinished: (job) => finished.push(`${job.name}:${job.status}`),
    });

    queue.addBrowserFiles([pickedFile('slow.pdf'), pickedFile('never.pdf')]);
    await flush();
    expect(statuses(queue.snapshot())).toEqual(['slow.pdf:working', 'never.pdf:queued']);

    // The dialog unmounted (the deferred-dispose microtask ran) mid-import.
    queue.dispose();
    gate.resolve({ status: 'imported', sourceId: 'src-slow' });
    await flush();

    expect(started).toEqual(['slow.pdf']);
    expect(finished).toEqual(['slow.pdf:imported']);
    expect(statuses(queue.snapshot())).toEqual(['slow.pdf:imported', 'never.pdf:queued']);
  });
});
