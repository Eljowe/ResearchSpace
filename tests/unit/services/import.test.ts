/**
 * Browser file reading for the import queue (`services/import.readBrowserFiles`).
 *
 * The dialog's hidden input and the browser drop zone both hand over `File`
 * objects. These tests pin the three outcomes the dialog has to tell apart: a
 * PDF the queue can take, a non-PDF that is skipped, and a PDF whose bytes
 * cannot be read — which used to reject inside `void addFiles(...)` and leave
 * the user with no message at all.
 */

import { describe, expect, it } from 'vitest';
import { readBrowserFiles } from '../../../src/services/import';

function pdfFile(name: string, text = 'paper bytes'): File {
  return new File([text], name, { type: 'application/pdf', lastModified: 1_700_000_000_000 });
}

/** A File whose read rejects; the dialog only reads these five fields. */
function unreadableFile(name: string): File {
  return {
    name,
    size: 4,
    type: 'application/pdf',
    lastModified: 0,
    arrayBuffer: () => Promise.reject(new Error('permission denied')),
  } as unknown as File;
}

describe('readBrowserFiles', () => {
  it('reads PDFs and reports how many files were skipped', async () => {
    const batch = await readBrowserFiles([
      pdfFile('attention.pdf'),
      new File(['notes'], 'notes.txt', { type: 'text/plain' }),
    ]);

    expect(batch.picked.map((file) => file.name)).toEqual(['attention.pdf']);
    expect(batch.picked[0]?.mimeType).toBe('application/pdf');
    expect(batch.picked[0]?.lastModified).toBe(1_700_000_000_000);
    expect(batch.picked[0]?.bytes).toBeInstanceOf(Uint8Array);
    expect(new TextDecoder().decode(batch.picked[0]?.bytes)).toBe('paper bytes');
    expect(batch.skipped).toBe(1);
    expect(batch.unreadable).toEqual([]);
  });

  it('accepts a .pdf name when the browser reports no MIME type', async () => {
    const batch = await readBrowserFiles([new File(['%PDF'], 'scanned.pdf')]);

    expect(batch.picked.map((file) => file.name)).toEqual(['scanned.pdf']);
    expect(batch.skipped).toBe(0);
  });

  it('keeps the rest of the batch when one read rejects', async () => {
    const batch = await readBrowserFiles([
      unreadableFile('locked.pdf'),
      pdfFile('fine.pdf'),
      new File(['x'], 'image.png', { type: 'image/png' }),
    ]);

    expect(batch.unreadable).toEqual(['locked.pdf']);
    expect(batch.picked.map((file) => file.name)).toEqual(['fine.pdf']);
    expect(batch.skipped).toBe(1);
  });

  it('is empty for an empty batch', async () => {
    await expect(readBrowserFiles([])).resolves.toEqual({
      picked: [],
      skipped: 0,
      unreadable: [],
    });
  });
});
