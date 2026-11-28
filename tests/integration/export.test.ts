/**
 * Export and monthly-usage contracts, plus the browser fallbacks.
 *
 * The three commands cross the IPC boundary with camelCase payloads/results;
 * these tests pin the shapes the Rust structs serialise and prove that a plain
 * browser refuses the desktop-only reads and writes with a typed error instead
 * of returning something that looks successful.
 */

import { describe, expect, it } from 'vitest';
import {
  briefUsageMonthResultSchema,
  commandResultSchemas,
  cslSourceRowSchema,
  exportSavePayloadSchema,
  exportSaveResultSchema,
  parseCommandResult,
  resultSchemaFor,
  sourcesCslListPayloadSchema,
} from '../../src/services/contracts';
import {
  CSL_EXPORT_NEEDS_DESKTOP,
  SAVE_EXPORT_NEEDS_DESKTOP,
  exportSourcesCsl,
  pickExportPath,
  saveExportFile,
} from '../../src/services/export';
import { monthlyUsage } from '../../src/services/brief/generate';

describe('export command contracts', () => {
  it('registers a result schema for all three commands', () => {
    for (const command of ['sources_csl_list', 'export_save', 'brief_usage_month']) {
      expect(resultSchemaFor(command), command).toBeDefined();
      expect(commandResultSchemas).toHaveProperty(command);
    }
  });

  it('parses a CSL source list, including a null-record row', () => {
    const parsed = parseCommandResult(commandResultSchemas.sources_csl_list!, [
      {
        sourceId: 'src-1',
        citeKey: 'okafor2024sparse',
        csl: { type: 'article-journal', title: 'A paper', DOI: '10.1000/x' },
      },
      { sourceId: 'src-2', citeKey: 'anon2099untitled', csl: {} },
    ]);

    expect(parsed).toHaveLength(2);
    expect(parsed[0]?.citeKey).toBe('okafor2024sparse');
    expect(parsed[1]?.csl).toEqual({});
  });

  it('keeps unknown stored CSL fields instead of stripping them', () => {
    const row = cslSourceRowSchema.parse({
      sourceId: 'src-1',
      citeKey: 'key',
      csl: { type: 'book', title: 'Title', abstract: 'Stored text', custom: 1 },
    });

    expect(row.csl.abstract).toBe('Stored text');
    expect(row.csl.custom).toBe(1);
  });

  it('rejects a row without a source id, key, or object record', () => {
    expect(cslSourceRowSchema.safeParse({ citeKey: 'k', csl: {} }).success).toBe(false);
    expect(cslSourceRowSchema.safeParse({ sourceId: 's', csl: {} }).success).toBe(false);
    expect(cslSourceRowSchema.safeParse({ sourceId: 's', citeKey: 'k', csl: null }).success).toBe(
      false,
    );
  });

  it('parses the optional project scope and trims it', () => {
    expect(sourcesCslListPayloadSchema.parse({})).toEqual({});
    expect(sourcesCslListPayloadSchema.parse({ projectId: '  proj-1  ' })).toEqual({
      projectId: 'proj-1',
    });
    expect(sourcesCslListPayloadSchema.safeParse({ projectId: '   ' }).success).toBe(false);
  });

  it('accepts only an absolute export path and parses its result', () => {
    expect(exportSavePayloadSchema.parse({ path: 'C:\\Exports\\a.bib', contents: '' })).toEqual({
      path: 'C:\\Exports\\a.bib',
      contents: '',
    });
    expect(exportSavePayloadSchema.parse({ path: '/home/me/a.ris', contents: 'x' })).toEqual({
      path: '/home/me/a.ris',
      contents: 'x',
    });

    expect(exportSavePayloadSchema.safeParse({ path: 'a.bib', contents: '' }).success).toBe(false);
    expect(
      exportSavePayloadSchema.safeParse({ path: '\\\\server\\share\\a.bib', contents: '' }).success,
    ).toBe(true);

    expect(
      parseCommandResult(exportSaveResultSchema, { path: 'C:\\Exports\\a.bib', bytes: 42 }),
    ).toEqual({ path: 'C:\\Exports\\a.bib', bytes: 42 });
    expect(exportSaveResultSchema.safeParse({ path: 'C:\\a.bib', bytes: -1 }).success).toBe(false);
  });

  it('parses a month of usage grouped by model', () => {
    const usage = parseCommandResult(commandResultSchemas.brief_usage_month!, {
      month: '2026-11',
      calls: 3,
      inputTokens: 1200,
      outputTokens: 800,
      models: [
        { provider: 'openai', model: 'gpt-5', calls: 2, inputTokens: 1000, outputTokens: 700 },
        { provider: 'ollama', model: 'qwen3:4b', calls: 1, inputTokens: 200, outputTokens: 100 },
      ],
    });

    expect(usage.month).toBe('2026-11');
    expect(usage.models).toHaveLength(2);
    expect(usage.models[1]?.model).toBe('qwen3:4b');

    expect(briefUsageMonthResultSchema.safeParse({ ...usage, month: '2026-13' }).success).toBe(
      false,
    );
    expect(briefUsageMonthResultSchema.safeParse({ ...usage, calls: -1 }).success).toBe(false);
    expect(
      briefUsageMonthResultSchema.safeParse({
        ...usage,
        models: [
          { provider: 'openai', model: 'gpt-5', calls: 1, inputTokens: -1, outputTokens: 0 },
        ],
      }).success,
    ).toBe(false);
  });
});

describe('desktop-only fallbacks in a browser', () => {
  it('refuses the full-CSL read with a typed desktop sentence', async () => {
    await expect(exportSourcesCsl()).rejects.toMatchObject({
      name: 'IpcError',
      code: 'E_VALIDATION',
      message: CSL_EXPORT_NEEDS_DESKTOP,
    });
  });

  it('refuses the native write before it validates a path', async () => {
    await expect(saveExportFile('C:\\Exports\\a.bib', 'x')).rejects.toMatchObject({
      name: 'IpcError',
      code: 'E_VALIDATION',
      message: SAVE_EXPORT_NEEDS_DESKTOP,
    });
  });

  it('refuses the monthly usage read instead of inventing a zero', async () => {
    await expect(monthlyUsage()).rejects.toMatchObject({
      name: 'IpcError',
      code: 'E_VALIDATION',
      message: "This month's usage needs the desktop app.",
    });
  });

  it('has no save dialog in a browser', async () => {
    await expect(pickExportPath('library-2026-11-22.bib', 'bib')).resolves.toBeNull();
  });
});
