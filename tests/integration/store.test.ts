import { describe, expect, it } from 'vitest';
import { IpcError, storeWritePayloadSchema } from '../../src/services/contracts';
import { createBrowserByteStore } from '../../src/services/store';

const SOURCE_ID = '0192f3a1-7c4b-7d2e-9f00-1a2b3c4d5e6f';

describe('browser byte store', () => {
  it('round-trips write, read and delete', async () => {
    const store = createBrowserByteStore();
    const bytes = Uint8Array.from([0x25, 0x50, 0x44, 0x46]);

    const stored = await store.write(SOURCE_ID, bytes);
    expect(stored).toEqual({ path: `sources/${SOURCE_ID}/original.pdf` });
    expect(await store.read(SOURCE_ID)).toEqual(Uint8Array.from([0x25, 0x50, 0x44, 0x46]));

    // The store keeps its own copy; mutating the caller's buffer changes nothing.
    bytes[0] = 0x00;
    expect(await store.read(SOURCE_ID)).toEqual(Uint8Array.from([0x25, 0x50, 0x44, 0x46]));

    await store.delete(SOURCE_ID);
    await expect(store.read(SOURCE_ID)).rejects.toBeInstanceOf(IpcError);
    await expect(store.read(SOURCE_ID)).rejects.toMatchObject({ code: 'E_NOT_FOUND' });
  });

  it('treats delete of an unknown id as a no-op', async () => {
    const store = createBrowserByteStore();

    await expect(store.delete('unknown-id')).resolves.toBeUndefined();
  });

  it('rejects traversal and absolute ids before storing anything', async () => {
    const store = createBrowserByteStore();
    const bytes = Uint8Array.from([1, 2, 3]);

    for (const id of ['../evil', 'a/../../evil', 'C:\\Windows\\System32', '/etc/passwd']) {
      expect(storeWritePayloadSchema.safeParse({ id, bytes }).success).toBe(false);
      await expect(store.write(id, bytes)).rejects.toMatchObject({ code: 'E_VALIDATION' });
      await expect(store.read(id)).rejects.toMatchObject({ code: 'E_VALIDATION' });
    }
  });
});
