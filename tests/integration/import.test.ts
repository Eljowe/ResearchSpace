import { describe, expect, it } from 'vitest';
import {
  IpcError,
  importPdfPayloadSchema,
  importResultSchema,
  type ImportResult,
} from '../../src/services/contracts';
import { importPdfInBrowser, type BrowserImportDeps } from '../../src/services/import';
import type { ByteStore, FileStore, PickedFile, StoredFile } from '../../src/services/store';

const PDF_BYTES = Uint8Array.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34]);

function pickedFile(name = 'E10.pdf'): PickedFile {
  return {
    name,
    size: PDF_BYTES.length,
    mimeType: 'application/pdf',
    bytes: PDF_BYTES.slice(),
    lastModified: 0,
  };
}

function fakeFileStore(files: PickedFile[]): FileStore {
  return {
    kind: 'browser',
    pickFiles: () => Promise.resolve(files),
    readText: () => Promise.resolve(''),
    saveText: () => Promise.resolve(),
  };
}

function fakeByteStore(): { byteStore: ByteStore; written: Map<string, Uint8Array> } {
  const written = new Map<string, Uint8Array>();
  const byteStore: ByteStore = {
    kind: 'browser',
    write(id: string, bytes: Uint8Array): Promise<StoredFile> {
      written.set(id, bytes.slice());
      return Promise.resolve({ path: `sources/${id}/original.pdf` });
    },
    read(id: string): Promise<Uint8Array> {
      const stored = written.get(id);
      if (stored === undefined) {
        return Promise.reject(new IpcError({ code: 'E_NOT_FOUND', message: 'No stored file.' }));
      }
      return Promise.resolve(stored.slice());
    },
    delete(id: string): Promise<void> {
      written.delete(id);
      return Promise.resolve();
    },
  };
  return { byteStore, written };
}

describe('import payload schema', () => {
  it.each([
    ['a Windows drive path', 'C:\\Papers\\E10.pdf', true],
    ['a Windows drive path with forward slashes', 'C:/Papers/E10.pdf', true],
    ['a UNC path', '\\\\server\\share\\E10.pdf', true],
    ['a POSIX path', '/home/me/papers/E10.pdf', true],
    ['a relative path', 'papers/E10.pdf', false],
    ['a bare file name', 'E10.pdf', false],
    ['an empty string', '', false],
  ])('validates path case %#', (_label, path, accepted) => {
    expect(importPdfPayloadSchema.safeParse({ path }).success).toBe(accepted);
  });
});

describe('import result schema', () => {
  it('accepts the imported and duplicate shapes', () => {
    expect(importResultSchema.parse({ status: 'imported', sourceId: 'src-1' })).toEqual({
      status: 'imported',
      sourceId: 'src-1',
    });
    expect(importResultSchema.parse({ status: 'duplicate', sourceId: 'src-1' })).toEqual({
      status: 'duplicate',
      sourceId: 'src-1',
    });
  });

  it('rejects unknown statuses and missing ids', () => {
    for (const value of [
      { status: 'failed', sourceId: 'src-1' },
      { status: 'imported' },
      { status: 'imported', sourceId: '' },
      { sourceId: 'src-1' },
    ]) {
      expect(importResultSchema.safeParse(value).success, JSON.stringify(value)).toBe(false);
    }
  });

  it('discriminates duplicates from new imports', () => {
    const result: ImportResult = importResultSchema.parse({
      status: 'duplicate',
      sourceId: '0192f3a1-7c4b-7d2e-9f00-1a2b3c4d5e6f',
    });

    expect(result.status).toBe('duplicate');
    if (result.status === 'duplicate') {
      expect(result.sourceId).toBe('0192f3a1-7c4b-7d2e-9f00-1a2b3c4d5e6f');
    } else {
      throw new Error('The schema parsed a duplicate as an import.');
    }
  });
});

describe('browser import fallback', () => {
  it('stores the picked PDF and reports its generated source id', async () => {
    const { byteStore, written } = fakeByteStore();
    const deps: BrowserImportDeps = {
      fileStore: fakeFileStore([pickedFile()]),
      byteStore,
      newId: () => 'import-1',
    };

    const result = await importPdfInBrowser(deps);

    expect(result).toEqual({ status: 'imported', sourceId: 'import-1' });
    expect(importResultSchema.parse(result)).toEqual(result);
    expect(written.get('import-1')).toEqual(PDF_BYTES);
  });

  it('imports only the first picked file', async () => {
    const { byteStore, written } = fakeByteStore();
    const deps: BrowserImportDeps = {
      fileStore: fakeFileStore([pickedFile('first.pdf'), pickedFile('second.pdf')]),
      byteStore,
      newId: () => 'import-only',
    };

    await importPdfInBrowser(deps);

    expect([...written.keys()]).toEqual(['import-only']);
  });

  it('rejects with E_VALIDATION and writes nothing when the picker is cancelled', async () => {
    const { byteStore, written } = fakeByteStore();
    const deps: BrowserImportDeps = {
      fileStore: fakeFileStore([]),
      byteStore,
      newId: () => 'never-used',
    };

    await expect(importPdfInBrowser(deps)).rejects.toBeInstanceOf(IpcError);
    await expect(importPdfInBrowser(deps)).rejects.toMatchObject({ code: 'E_VALIDATION' });
    expect(written.size).toBe(0);
  });
});
