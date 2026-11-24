import { describe, expect, it } from 'vitest';
import {
  commandResultSchemas,
  maintenanceDeletedSummarySchema,
  maintenancePurgeResultSchema,
  type PurgeResult,
} from '../../src/services/contracts';
import {
  PURGE_NEEDS_DESKTOP_MESSAGE,
  deletedSourcesSummary,
  purgeDeletedSources,
} from '../../src/services/maintenance';

const summary = { sources: 3, bytes: 12_400_000 };

const purged: PurgeResult = {
  purged: 3,
  bytesFreed: 12_400_000,
  failed: [],
};

describe('purge deleted papers contracts', () => {
  it('registers both command results', () => {
    expect(commandResultSchemas).toHaveProperty('maintenance_deleted_summary');
    expect(commandResultSchemas).toHaveProperty('maintenance_purge');
  });

  it('parses a well-formed summary and purge result', () => {
    expect(maintenanceDeletedSummarySchema.parse(summary)).toEqual(summary);
    expect(maintenancePurgeResultSchema.parse(purged)).toEqual(purged);
    expect(
      maintenancePurgeResultSchema.parse({
        purged: 1,
        bytesFreed: 10,
        failed: [{ sourceId: 'src-1', message: 'The file is in use.' }],
      }),
    ).toEqual({
      purged: 1,
      bytesFreed: 10,
      failed: [{ sourceId: 'src-1', message: 'The file is in use.' }],
    });
  });

  it.each([
    ['a negative source count', { sources: -1, bytes: 0 }],
    ['a negative byte count', { sources: 0, bytes: -1 }],
    ['a fractional count', { sources: 1.5, bytes: 0 }],
  ])('rejects %s in a summary', (_label, payload) => {
    expect(maintenanceDeletedSummarySchema.safeParse(payload).success).toBe(false);
  });

  it.each([
    ['a missing failed list', { purged: 0, bytesFreed: 0 }],
    ['a negative purged count', { purged: -1, bytesFreed: 0, failed: [] }],
    ['a negative freed size', { purged: 0, bytesFreed: -1, failed: [] }],
    ['a failure without a message', { purged: 0, bytesFreed: 0, failed: [{ sourceId: 'src-1' }] }],
  ])('rejects %s in a purge result', (_label, payload) => {
    expect(maintenancePurgeResultSchema.safeParse(payload).success).toBe(false);
  });
});

describe('purge deleted papers browser fallbacks', () => {
  it('refuses the summary with the exact desktop sentence', async () => {
    await expect(deletedSourcesSummary()).rejects.toMatchObject({
      code: 'E_VALIDATION',
      message: PURGE_NEEDS_DESKTOP_MESSAGE,
      details: { field: 'purge' },
    });
  });

  it('refuses a purge with the exact desktop sentence', async () => {
    await expect(purgeDeletedSources()).rejects.toMatchObject({
      code: 'E_VALIDATION',
      message: PURGE_NEEDS_DESKTOP_MESSAGE,
      details: { field: 'purge' },
    });
  });
});
