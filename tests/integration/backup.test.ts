import { describe, expect, it } from 'vitest';
import {
  backupListInPayloadSchema,
  backupListInResultSchema,
  backupRestoreFromPayloadSchema,
  backupRestoreFromResultSchema,
  commandResultSchemas,
  restoreResultSchema,
  type BackupInfo,
  type RestoreResult,
} from '../../src/services/contracts';
import {
  BackupNeedsDesktopError,
  listBackupsIn,
  restoreBackupFrom,
} from '../../src/services/backup';

const entry: BackupInfo = {
  path: 'D:\\researchSpace-backups\\researchspace-backup-20260101-120000',
  createdAt: '2026-01-01T12:00:00.000Z',
  bytes: 4_096,
  sources: 3,
};

const restored: RestoreResult = {
  restoredFrom: entry.path,
  preRestorePath: 'C:\\app-data\\pre-restore-20260102-120000',
  schemaVersion: 12,
  sources: 3,
};

describe('backup folder contracts', () => {
  it('registers both command results with the existing shapes', () => {
    expect(commandResultSchemas).toHaveProperty('backup_list_in');
    expect(commandResultSchemas).toHaveProperty('backup_restore_from');
    expect(backupListInResultSchema.parse([entry])).toEqual([entry]);
    expect(backupRestoreFromResultSchema.parse(restored)).toEqual(restored);
    expect(backupRestoreFromResultSchema).toBe(restoreResultSchema);
  });

  it('accepts an absolute folder and a single-segment name', () => {
    expect(backupListInPayloadSchema.parse({ folder: '  D:\\backups  ' })).toEqual({
      folder: 'D:\\backups',
    });
    expect(
      backupRestoreFromPayloadSchema.parse({
        folder: 'D:\\backups',
        name: 'researchspace-backup-20260101-120000',
      }),
    ).toEqual({
      folder: 'D:\\backups',
      name: 'researchspace-backup-20260101-120000',
    });
  });

  it.each([
    ['a relative folder', { folder: 'backups' }],
    ['an empty folder', { folder: '   ' }],
    ['a missing folder', {}],
  ])('rejects %s', (_label, payload) => {
    expect(backupListInPayloadSchema.safeParse(payload).success).toBe(false);
  });

  it.each([
    ['a name with a parent segment', { folder: 'D:\\backups', name: '../escape' }],
    ['a name with a slash', { folder: 'D:\\backups', name: 'a/b' }],
    ['an absolute name', { folder: 'D:\\backups', name: 'D:\\backups' }],
    ['an empty name', { folder: 'D:\\backups', name: '' }],
    ['a relative folder', { folder: 'backups', name: 'one' }],
  ])('rejects %s', (_label, payload) => {
    expect(backupRestoreFromPayloadSchema.safeParse(payload).success).toBe(false);
  });
});

describe('backup browser fallbacks', () => {
  it('refuses a folder list with a typed validation error', async () => {
    const failure = await listBackupsIn('D:\\backups').catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(BackupNeedsDesktopError);
    expect(failure).toMatchObject({ code: 'E_VALIDATION' });
    expect(failure).toMatchObject({ message: expect.stringContaining('desktop app') });
  });

  it('refuses a folder restore with a typed validation error', async () => {
    await expect(restoreBackupFrom('D:\\backups', 'researchspace-backup-1')).rejects.toMatchObject({
      code: 'E_VALIDATION',
      message: expect.stringContaining('desktop app'),
    });
  });

  it('refuses a relative folder in browser mode too', async () => {
    await expect(listBackupsIn('backups')).rejects.toMatchObject({ code: 'E_VALIDATION' });
  });
});
