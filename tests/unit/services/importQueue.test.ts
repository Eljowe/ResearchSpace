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
 *   in-flight job finish and report, so closing the dialog never loses a result;
 *   the job keeps its own picked-file snapshot, so a dispose that lands inside
 *   the page-count pre-check cannot send a browser file down the desktop path;
 * - an oversized PDF must fail its job before the import command creates a
 *   source row (M6-12), while an unreadable page count must not.
 */

import { describe, expect, it } from 'vitest';
import type { PickedFile } from '../../../src/services/store';
import { createImportQueue } from '../../../src/services/importQueue';
import type { ImportResult } from '../../../src/services/contracts';
import type { ImportJob } from '../../../src/features/library/importQueueModel';
import { failureLabel } from '../../../src/features/library/importQueueModel';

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
const noAnalysis = (): Promise<undefined> => Promise.resolve(undefined);

/**
 * The page-count pre-check loads pdf.js in production; tests inject a count
 * unless the case is about the check itself.
 */
const smallPageCount = (): Promise<number> => Promise.resolve(1);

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
      analyze: noAnalysis,
      countPages: smallPageCount,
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
      analyze: noAnalysis,
      countPages: smallPageCount,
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
      analyze: noAnalysis,
      countPages: smallPageCount,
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
      analyze: noAnalysis,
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
      analyze: noAnalysis,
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
      analyze: noAnalysis,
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
      analyze: noAnalysis,
      countPages: smallPageCount,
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

  it('keeps a dispose that lands inside the page-count pre-check on the browser path', async () => {
    // The M6-12 pre-check opened a window between `start` and the import; a
    // dialog close inside it used to clear the picked file, and the job fell
    // back to the desktop `importPdf` with a browser file name as a path.
    const counted = deferred<number>();
    const imported = deferred<ImportResult>();
    const desktopPaths: string[] = [];
    const browserFiles: string[] = [];
    const finished: string[] = [];
    const queue = createImportQueue({
      importPdf: (path) => {
        desktopPaths.push(path);
        return Promise.resolve({ status: 'imported', sourceId: 'src-desktop' });
      },
      importBrowserFile: (file) => {
        browserFiles.push(file.name);
        return imported.promise;
      },
      countPages: () => counted.promise,
      analyze: noAnalysis,
      onFinished: (job) => finished.push(`${job.name}:${job.status}`),
    });

    queue.addBrowserFiles([pickedFile('after-close.pdf')]);
    await flush();
    expect(statuses(queue.snapshot())).toEqual(['after-close.pdf:working']);

    // The dialog unmounted while the page count was still being read.
    queue.dispose();
    counted.resolve(1);
    await flush();
    imported.resolve({ status: 'imported', sourceId: 'src-after-close' });
    await flush();

    expect(desktopPaths).toEqual([]);
    expect(browserFiles).toEqual(['after-close.pdf']);
    expect(statuses(queue.snapshot())).toEqual(['after-close.pdf:imported']);
    expect(finished).toEqual(['after-close.pdf:imported']);
  });
});

describe('page-count refusal before import', () => {
  it('fails a document over the page limit and never calls the import dependency', async () => {
    const imported: string[] = [];
    const counted: number[] = [];
    const queue = createImportQueue({
      importBrowserFile: (file) => {
        imported.push(file.name);
        return Promise.resolve({ status: 'imported', sourceId: 'src-huge' });
      },
      countPages: (bytes) => {
        counted.push(bytes.byteLength);
        return Promise.resolve(1_001);
      },
      analyze: noAnalysis,
    });

    queue.addBrowserFiles([pickedFile('huge.pdf')]);
    await flush();

    expect(counted).toEqual([8]);
    expect(imported).toEqual([]);
    expect(statuses(queue.snapshot())).toEqual(['huge.pdf:failed']);
    const job = queue.snapshot()[0];
    expect(job?.errorCode).toBe('E_PDF_TOO_LARGE');
    expect(failureLabel(job?.errorCode)).toBe('Too many pages');
  });

  it('imports when the page count is accepted', async () => {
    const imported: string[] = [];
    const queue = createImportQueue({
      importBrowserFile: (file) => {
        imported.push(file.name);
        return Promise.resolve({ status: 'imported', sourceId: 'src-ok' });
      },
      countPages: () => Promise.resolve(1_000),
      analyze: noAnalysis,
    });

    queue.addBrowserFiles([pickedFile('long.pdf')]);
    await flush();

    expect(imported).toEqual(['long.pdf']);
    expect(statuses(queue.snapshot())).toEqual(['long.pdf:imported']);
    expect(queue.snapshot()[0]?.errorCode).toBeUndefined();
  });

  it('imports when the page count cannot be read', async () => {
    const imported: string[] = [];
    const queue = createImportQueue({
      importBrowserFile: (file) => {
        imported.push(file.name);
        return Promise.resolve({ status: 'imported', sourceId: 'src-unreadable-count' });
      },
      countPages: () => Promise.reject(new Error('encrypted document')),
      analyze: noAnalysis,
    });

    queue.addBrowserFiles([pickedFile('encrypted.pdf')]);
    await flush();

    expect(imported).toEqual(['encrypted.pdf']);
    expect(statuses(queue.snapshot())).toEqual(['encrypted.pdf:imported']);
  });
});

describe('search body indexing', () => {
  it('indexes the extracted text of an imported job and not a duplicate', async () => {
    const indexed: { id: string; text: string }[] = [];
    const queue = createImportQueue({
      importPdf: (path) =>
        Promise.resolve(
          path.endsWith('new.pdf')
            ? { status: 'imported', sourceId: 'src-new' }
            : { status: 'duplicate', sourceId: 'src-existing' },
        ),
      analyze: () => Promise.resolve({ text: 'sparse routing couples gates' }),
      indexBody: (sourceId, text) => {
        indexed.push({ id: sourceId, text });
        return Promise.resolve();
      },
    });

    queue.addPaths(['C:\\papers\\new.pdf']);
    await flush();
    queue.addPaths(['C:\\papers\\old.pdf']);
    await flush();

    expect(indexed).toEqual([{ id: 'src-new', text: 'sparse routing couples gates' }]);
    expect(statuses(queue.snapshot())).toEqual(['new.pdf:imported', 'old.pdf:duplicate']);
  });

  it('does not index when extraction returned no analysis', async () => {
    const indexed: string[] = [];
    const queue = createImportQueue({
      importPdf: () => Promise.resolve({ status: 'imported', sourceId: 'src-1' }),
      analyze: noAnalysis,
      indexBody: (sourceId) => {
        indexed.push(sourceId);
        return Promise.resolve();
      },
    });

    queue.addPaths(['C:\\papers\\a.pdf']);
    await flush();

    expect(indexed).toEqual([]);
    expect(statuses(queue.snapshot())).toEqual(['a.pdf:imported']);
  });

  it('keeps a successful import when the index call fails', async () => {
    const queue = createImportQueue({
      importPdf: () => Promise.resolve({ status: 'imported', sourceId: 'src-1' }),
      analyze: () => Promise.resolve({ text: 'attention text' }),
      indexBody: () => Promise.reject(new Error('index unavailable')),
    });

    queue.addPaths(['C:\\papers\\a.pdf']);
    await flush();

    expect(statuses(queue.snapshot())).toEqual(['a.pdf:imported']);
    expect(queue.snapshot()[0]?.errorCode).toBeUndefined();
  });

  it('still applies the density warning alongside indexing', async () => {
    const indexed: string[] = [];
    const queue = createImportQueue({
      importPdf: () => Promise.resolve({ status: 'imported', sourceId: 'src-1' }),
      analyze: () => Promise.resolve({ text: 'scan text', warning: 'scanned' }),
      indexBody: (_sourceId, text) => {
        indexed.push(text);
        return Promise.resolve();
      },
    });

    queue.addPaths(['C:\\papers\\scan.pdf']);
    await flush();

    const job = queue.snapshot()[0];
    expect(job?.status).toBe('imported');
    expect(job?.warning).toBe('scanned');
    expect(indexed).toEqual(['scan text']);
  });
});
