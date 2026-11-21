/**
 * Native picker seam (filePicker). The Tauri dialog plugin is mocked, so the
 * tests prove the normalisation and the browser fallback without a desktop app:
 * cancel, a single path, a failure, and the options the OS dialog receives.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const { openMock, isTauriRuntimeMock } = vi.hoisted(() => ({
  openMock: vi.fn(),
  isTauriRuntimeMock: vi.fn(),
}));

vi.mock('@tauri-apps/plugin-dialog', () => ({ open: openMock }));
vi.mock('../../../src/services/ipc', () => ({ isTauriRuntime: isTauriRuntimeMock }));

import { pickPdfPaths } from '../../../src/services/filePicker';

describe('pickPdfPaths', () => {
  beforeEach(() => {
    openMock.mockReset();
    isTauriRuntimeMock.mockReset();
  });

  it('asks the OS dialog for several PDFs and returns the chosen paths', async () => {
    isTauriRuntimeMock.mockReturnValue(true);
    openMock.mockResolvedValue(['C:\\Papers\\attention.pdf', 'C:\\Papers\\resnet.pdf']);

    await expect(pickPdfPaths()).resolves.toEqual([
      'C:\\Papers\\attention.pdf',
      'C:\\Papers\\resnet.pdf',
    ]);
    expect(openMock).toHaveBeenCalledTimes(1);
    expect(openMock).toHaveBeenCalledWith({
      multiple: true,
      directory: false,
      title: 'Choose PDF papers',
      filters: [{ name: 'PDF documents', extensions: ['pdf'] }],
    });
  });

  it('normalises a single path to a one-item list', async () => {
    isTauriRuntimeMock.mockReturnValue(true);
    openMock.mockResolvedValue('C:\\Papers\\attention.pdf');

    await expect(pickPdfPaths()).resolves.toEqual(['C:\\Papers\\attention.pdf']);
  });

  it('resolves an empty list when the dialog is cancelled', async () => {
    isTauriRuntimeMock.mockReturnValue(true);
    openMock.mockResolvedValue(null);

    await expect(pickPdfPaths()).resolves.toEqual([]);
  });

  it('reports a picker that cannot open instead of looking like a cancel', async () => {
    isTauriRuntimeMock.mockReturnValue(true);
    openMock.mockRejectedValue(new Error('permission denied for C:\\Users\\me\\papers'));

    await expect(pickPdfPaths()).rejects.toMatchObject({
      name: 'IpcError',
      code: 'E_IO',
      message: 'The file picker could not open.',
    });
  });

  it('reduces a plugin failure to its code, never the plugin text', async () => {
    isTauriRuntimeMock.mockReturnValue(true);
    openMock.mockRejectedValue(new Error('C:\\Users\\me\\papers\\attention.pdf is locked'));

    await expect(pickPdfPaths()).rejects.toMatchObject({
      details: { cause: 'E_INTERNAL' },
    });
  });

  it('drops values that are not paths', async () => {
    isTauriRuntimeMock.mockReturnValue(true);
    openMock.mockResolvedValue([42, '', 'C:\\Papers\\attention.pdf', null]);

    await expect(pickPdfPaths()).resolves.toEqual(['C:\\Papers\\attention.pdf']);
  });

  it('resolves an empty list in a browser and never opens the OS dialog', async () => {
    isTauriRuntimeMock.mockReturnValue(false);

    await expect(pickPdfPaths()).resolves.toEqual([]);
    expect(openMock).not.toHaveBeenCalled();
  });
});
