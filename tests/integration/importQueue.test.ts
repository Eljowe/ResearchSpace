import { describe, expect, it } from 'vitest';
import {
  IpcError,
  importUrlPayloadSchema,
  resultSchemaFor,
  urlImportResultSchema,
  type ImportResult,
  type UrlImportResult,
} from '../../src/services/contracts';
import { createImportQueue } from '../../src/services/importQueue';
import { importFromUrl } from '../../src/services/urlImport';
import type { PickedFile } from '../../src/services/store';
import type { ImportJob } from '../../src/features/library/importQueueModel';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

/** Lets every pending promise callback run. */
async function flush(): Promise<void> {
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });
}

function statuses(jobs: readonly ImportJob[]): string[] {
  return jobs.map((job) => job.status);
}

function pickedFile(name: string, size = 8): PickedFile {
  return {
    name,
    size,
    mimeType: 'application/pdf',
    bytes: Uint8Array.from([0x25, 0x50, 0x44, 0x46, 0, 0, 0, 0]),
    lastModified: 0,
  };
}

const OK: ImportResult = { status: 'imported', sourceId: 'src-1' };

describe('import_url contracts', () => {
  it('parses the three result kinds', () => {
    const pdf = urlImportResultSchema.parse({
      kind: 'pdf',
      sourceId: 'src-1',
      status: 'imported',
    });
    const duplicate = urlImportResultSchema.parse({ kind: 'duplicate', sourceId: 'src-2' });
    const metadataOnly = urlImportResultSchema.parse({
      kind: 'metadata-only',
      sourceId: 'src-3',
      csl: {
        id: 'src-3',
        type: 'article-journal',
        title: 'A paper without a PDF',
        DOI: '10.5555/nopdf',
      },
    });

    expect(pdf.kind).toBe('pdf');
    expect(duplicate.kind).toBe('duplicate');
    expect(metadataOnly.kind).toBe('metadata-only');
  });

  it('rejects unknown kinds, empty ids, and an unknown PDF status', () => {
    for (const value of [
      { kind: 'page', sourceId: 'src-1' },
      { kind: 'pdf', sourceId: '', status: 'imported' },
      { kind: 'pdf', sourceId: 'src-1', status: 'linked' },
      { kind: 'metadata-only', sourceId: 'src-1', csl: { type: 'webpage' } },
      { kind: 'duplicate' },
    ]) {
      expect(urlImportResultSchema.safeParse(value).success, JSON.stringify(value)).toBe(false);
    }
  });

  it('accepts only https URLs and registers the import_url contract', () => {
    expect(importUrlPayloadSchema.safeParse({ url: 'https://example.test/a.pdf' }).success).toBe(
      true,
    );
    expect(importUrlPayloadSchema.safeParse({ url: 'http://example.test/a.pdf' }).success).toBe(
      false,
    );
    expect(importUrlPayloadSchema.safeParse({ url: '' }).success).toBe(false);
    expect(resultSchemaFor('import_url')).toBeDefined();
  });
});

describe('browser URL import', () => {
  it('rejects with a clear typed error instead of pretending to fetch', async () => {
    await expect(importFromUrl('https://example.test/a.pdf')).rejects.toBeInstanceOf(IpcError);
    await expect(importFromUrl('https://example.test/a.pdf')).rejects.toMatchObject({
      code: 'E_VALIDATION',
      message: 'URL import needs the desktop app.',
    });
  });

  it('rejects a non-https URL before the runtime check', async () => {
    await expect(importFromUrl('http://example.test/a.pdf')).rejects.toMatchObject({
      code: 'E_VALIDATION',
    });
  });
});

describe('sequential import queue', () => {
  it('runs one job at a time and records each outcome', async () => {
    const calls: string[] = [];
    const gates: Deferred<ImportResult>[] = [];
    const finished: string[] = [];
    let active = 0;
    let maxActive = 0;

    const queue = createImportQueue({
      importPdf: (path) => {
        calls.push(path);
        active += 1;
        maxActive = Math.max(maxActive, active);
        const gate = deferred<ImportResult>();
        gates.push(gate);
        return gate.promise.finally(() => {
          active -= 1;
        });
      },
      onFinished: (job) => finished.push(job.status),
    });

    queue.addPaths(['C:\\papers\\a.pdf', 'C:\\papers\\b.pdf', 'C:\\papers\\c.pdf']);
    await flush();

    expect(calls).toEqual(['C:\\papers\\a.pdf']);
    expect(statuses(queue.snapshot())).toEqual(['working', 'queued', 'queued']);

    gates[0]?.resolve({ status: 'imported', sourceId: 'src-1' });
    await flush();
    expect(calls).toEqual(['C:\\papers\\a.pdf', 'C:\\papers\\b.pdf']);

    gates[1]?.resolve({ status: 'duplicate', sourceId: 'src-2' });
    await flush();
    expect(calls).toHaveLength(3);

    gates[2]?.resolve({ status: 'imported', sourceId: 'src-3' });
    await flush();

    expect(statuses(queue.snapshot())).toEqual(['imported', 'duplicate', 'imported']);
    expect(maxActive).toBe(1);
    expect(finished).toEqual(['imported', 'duplicate', 'imported']);
    expect(queue.snapshot().map((job) => job.sourceId)).toEqual(['src-1', 'src-2', 'src-3']);
  });

  it('cancels the queue but lets the in-flight job finish', async () => {
    const calls: string[] = [];
    const gate = deferred<ImportResult>();

    const queue = createImportQueue({
      importPdf: (path) => {
        calls.push(path);
        return calls.length === 1 ? gate.promise : Promise.resolve(OK);
      },
    });

    queue.addPaths(['C:\\papers\\a.pdf', 'C:\\papers\\b.pdf', 'C:\\papers\\c.pdf']);
    await flush();

    expect(statuses(queue.snapshot())).toEqual(['working', 'queued', 'queued']);
    queue.cancel();

    expect(statuses(queue.snapshot())).toEqual(['working']);
    expect(calls).toEqual(['C:\\papers\\a.pdf']);

    gate.resolve({ status: 'imported', sourceId: 'src-1' });
    await flush();

    expect(statuses(queue.snapshot())).toEqual(['imported']);
    expect(calls).toEqual(['C:\\papers\\a.pdf']);
  });

  it('retries a failed job without disturbing the others', async () => {
    let attempts = 0;
    const queue = createImportQueue({
      importPdf: () => {
        attempts += 1;
        if (attempts === 1) {
          return Promise.reject(new IpcError({ code: 'E_IO', message: 'The disk is full.' }));
        }
        return Promise.resolve({ status: 'imported', sourceId: 'src-1' });
      },
    });

    queue.addPaths(['C:\\papers\\a.pdf']);
    await flush();

    const failed = queue.snapshot()[0];
    expect(failed?.status).toBe('failed');
    expect(failed?.errorCode).toBe('E_IO');
    expect(failed).toBeDefined();

    queue.retry(failed?.id ?? 'missing');
    expect(queue.snapshot()[0]?.status).toBe('working');
    await flush();

    expect(attempts).toBe(2);
    expect(queue.snapshot()[0]?.status).toBe('imported');
    expect(queue.snapshot()[0]?.errorCode).toBeUndefined();
  });

  it('maps a non-IpcError failure to E_INTERNAL', async () => {
    const queue = createImportQueue({
      importPdf: () => Promise.reject(new Error('boom')),
    });

    queue.addPaths(['C:\\papers\\a.pdf']);
    await flush();

    expect(queue.snapshot()[0]?.status).toBe('failed');
    expect(queue.snapshot()[0]?.errorCode).toBe('E_INTERNAL');
  });
});

describe('URL and browser jobs in the queue', () => {
  it('routes https values to the URL importer and metadata-only to imported', async () => {
    const pdfCalls: string[] = [];
    const urlCalls: string[] = [];
    const queue = createImportQueue({
      importPdf: (path) => {
        pdfCalls.push(path);
        return Promise.resolve(OK);
      },
      importUrl: (url): Promise<UrlImportResult> => {
        urlCalls.push(url);
        if (url.endsWith('/nopdf')) {
          return Promise.resolve({
            kind: 'metadata-only',
            sourceId: 'src-citation',
            csl: { id: 'src-citation', type: 'article-journal', title: 'Citation only' },
          });
        }
        return Promise.resolve({ kind: 'duplicate', sourceId: 'src-existing' });
      },
    });

    queue.addUrls(['https://example.test/article/nopdf', 'https://example.test/known']);
    await flush();

    expect(pdfCalls).toEqual([]);
    expect(urlCalls).toEqual(['https://example.test/article/nopdf', 'https://example.test/known']);
    expect(statuses(queue.snapshot())).toEqual(['imported', 'duplicate']);
    expect(queue.snapshot().map((job) => job.sourceId)).toEqual(['src-citation', 'src-existing']);
  });

  it('fails a URL job in browser mode with the desktop-only error', async () => {
    const queue = createImportQueue({
      importPdf: () => Promise.resolve(OK),
    });

    queue.addUrls(['https://example.test/a.pdf']);
    await flush();

    expect(queue.snapshot()[0]?.status).toBe('failed');
    expect(queue.snapshot()[0]?.errorCode).toBe('E_VALIDATION');
  });

  it('imports picked browser files through the browser file path', async () => {
    const seen: PickedFile[] = [];
    const queue = createImportQueue({
      importPdf: () => Promise.reject(new Error('the desktop path must not run')),
      importBrowserFile: (file) => {
        seen.push(file);
        return Promise.resolve({ status: 'imported', sourceId: `src-${seen.length}` });
      },
      countPages: () => Promise.resolve(5),
    });

    queue.addBrowserFiles([pickedFile('attention.pdf', 12)]);
    await flush();

    expect(seen.map((file) => file.name)).toEqual(['attention.pdf']);
    const job = queue.snapshot()[0];
    expect(job?.name).toBe('attention.pdf');
    expect(job?.bytes).toBe(12);
    expect(job?.status).toBe('imported');
    expect(job?.sourceId).toBe('src-1');
  });
});
