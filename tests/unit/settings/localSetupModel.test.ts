/**
 * Local-model setup stages (`features/settings/localSetupModel`).
 *
 * The card's ordering rules live in one pure function: an external server wins
 * over a failed runtime, a browser never installs, and a pull only counts for
 * the model being asked about. These tables pin each branch and the progress
 * clamp the bar renders.
 */

import { describe, expect, it } from 'vitest';
import { messageFor } from '../../../src/lib/errors';
import {
  IpcError,
  type LocalModelState,
  type LocalRuntimeState,
  type LocalServiceStatus,
} from '../../../src/services/contracts';
import {
  RUNTIME_ARCHIVE_FALLBACK_BYTES,
  approxModelDownloadBytes,
  approxSetupDiskGb,
  archiveBytesFor,
  formatBytes,
  localSetupStage,
  progressPercent,
  setupErrorMessage,
  type LocalSetupStage,
  type LocalSetupStageInput,
} from '../../../src/features/settings/localSetupModel';

const runtimeIdle: LocalRuntimeState = {
  phase: 'idle',
  completed: 0,
  total: 0,
  archiveBytes: 0,
};
const runtimeDownloading: LocalRuntimeState = {
  phase: 'downloading',
  completed: 512,
  total: 1_618_522_644,
  archiveBytes: 1_618_522_644,
};
const runtimeExtracting: LocalRuntimeState = {
  phase: 'extracting',
  completed: 0,
  total: 0,
  archiveBytes: 1_618_522_644,
};
const runtimeReady: LocalRuntimeState = {
  phase: 'ready',
  completed: 0,
  total: 0,
  archiveBytes: 187_626_746,
  version: '0.40.17',
};
const runtimeFailed: LocalRuntimeState = {
  phase: 'failed',
  completed: 0,
  total: 0,
  archiveBytes: 0,
  message: 'The local model runtime could not be downloaded.',
};
const runtimeCancelled: LocalRuntimeState = {
  phase: 'cancelled',
  completed: 0,
  total: 0,
  archiveBytes: 0,
};

const serviceNotInstalled: LocalServiceStatus = {
  mode: 'notInstalled',
  endpoint: '',
  running: false,
  models: [],
};
const serviceExternal: LocalServiceStatus = {
  mode: 'external',
  endpoint: 'http://127.0.0.1:11434',
  running: true,
  models: ['qwen3:4b'],
};
const serviceExternalEmpty: LocalServiceStatus = {
  ...serviceExternal,
  models: [],
};
const serviceManaged: LocalServiceStatus = {
  mode: 'managed',
  endpoint: 'http://127.0.0.1:11500',
  running: true,
  models: ['qwen3:4b'],
  version: '0.40.17',
};

const modelIdle: LocalModelState = { phase: 'idle', model: '', completed: 0, total: 0 };
const modelPulling = (model: string): LocalModelState => ({
  phase: 'pulling',
  model,
  completed: 1_250_000_000,
  total: 2_500_000_000,
});
const modelFailed = (model: string): LocalModelState => ({
  phase: 'failed',
  model,
  completed: 0,
  total: 0,
  message: 'The model download stopped.',
});
const modelReady = (model: string): LocalModelState => ({
  phase: 'ready',
  model,
  completed: 0,
  total: 0,
});

const MODEL = 'qwen3:4b';

/** One row of the stage table; omitted reads default to "loading" inputs. */
interface StageCase {
  name: string;
  input: Partial<LocalSetupStageInput>;
  expected: LocalSetupStage;
}

const stageCases: StageCase[] = [
  {
    name: 'a browser is unsupported before any read',
    input: { browser: true },
    expected: { stage: 'unsupported' },
  },
  {
    name: 'a missing runtime read is loading',
    input: { runtime: null, service: serviceExternal },
    expected: { stage: 'loading' },
  },
  {
    name: 'a missing service read is loading',
    input: { runtime: runtimeReady, service: null },
    expected: { stage: 'loading' },
  },
  {
    name: 'an idle runtime with no service asks for the runtime install',
    input: { runtime: runtimeIdle, service: serviceNotInstalled },
    expected: { stage: 'install-runtime' },
  },
  {
    name: 'a downloading runtime reports bytes',
    input: { runtime: runtimeDownloading, service: serviceNotInstalled },
    expected: {
      stage: 'installing-runtime',
      phase: 'downloading',
      completed: 512,
      total: 1_618_522_644,
    },
  },
  {
    name: 'an extracting runtime keeps the extraction phase',
    input: { runtime: runtimeExtracting, service: serviceNotInstalled },
    expected: { stage: 'installing-runtime', phase: 'extracting', completed: 0, total: 0 },
  },
  {
    name: 'a cancelled runtime install is cancelled',
    input: { runtime: runtimeCancelled, service: serviceNotInstalled },
    expected: { stage: 'cancelled' },
  },
  {
    name: 'a failed runtime install reports the runtime message',
    input: { runtime: runtimeFailed, service: serviceNotInstalled },
    expected: { stage: 'failed', message: 'The local model runtime could not be downloaded.' },
  },
  {
    name: 'a ready runtime with no service asks to start it',
    input: { runtime: runtimeReady, service: serviceNotInstalled },
    expected: { stage: 'start-service' },
  },
  {
    name: 'an external server with the model installed is ready',
    input: { runtime: runtimeReady, service: serviceExternal, modelState: modelIdle },
    expected: {
      stage: 'ready',
      mode: 'external',
      endpoint: 'http://127.0.0.1:11434',
      model: MODEL,
    },
  },
  {
    name: 'a managed server with the model installed is ready and keeps its version',
    input: { runtime: runtimeReady, service: serviceManaged, modelState: modelIdle },
    expected: {
      stage: 'ready',
      mode: 'managed',
      endpoint: 'http://127.0.0.1:11500',
      model: MODEL,
      version: '0.40.17',
    },
  },
  {
    name: 'an external server without the model asks for a pull',
    input: { runtime: runtimeReady, service: serviceExternalEmpty, modelState: modelIdle },
    expected: { stage: 'pull-model', model: MODEL },
  },
  {
    name: 'a pull for the same model is showing progress',
    input: {
      runtime: runtimeReady,
      service: serviceExternalEmpty,
      modelState: modelPulling(MODEL),
    },
    expected: {
      stage: 'pulling-model',
      model: MODEL,
      completed: 1_250_000_000,
      total: 2_500_000_000,
    },
  },
  {
    name: 'a pull for a different model is ignored',
    input: {
      runtime: runtimeReady,
      service: serviceExternalEmpty,
      modelState: modelPulling('llama3:8b'),
    },
    expected: { stage: 'pull-model', model: MODEL },
  },
  {
    name: 'a failed pull for the same model reports its message',
    input: { runtime: runtimeReady, service: serviceExternalEmpty, modelState: modelFailed(MODEL) },
    expected: { stage: 'failed', message: 'The model download stopped.' },
  },
  {
    name: 'a finished pull for the same model is ready even before the list catches up',
    input: { runtime: runtimeReady, service: serviceExternalEmpty, modelState: modelReady(MODEL) },
    expected: {
      stage: 'ready',
      mode: 'external',
      endpoint: 'http://127.0.0.1:11434',
      model: MODEL,
    },
  },
  {
    name: 'an external server wins over a failed runtime',
    input: { runtime: runtimeFailed, service: serviceExternal, modelState: modelIdle },
    expected: {
      stage: 'ready',
      mode: 'external',
      endpoint: 'http://127.0.0.1:11434',
      model: MODEL,
    },
  },
];

describe('localSetupStage', () => {
  it.each(stageCases)('$name', ({ input, expected }) => {
    const stage = localSetupStage({
      browser: false,
      runtime: runtimeIdle,
      service: serviceNotInstalled,
      modelState: modelIdle,
      model: MODEL,
      ...input,
    });

    expect(stage).toEqual(expected);
  });
});

describe('progressPercent', () => {
  it.each([
    { name: 'a zero total reports 0', completed: 0, total: 0, expected: 0 },
    { name: 'halfway is 50', completed: 50, total: 100, expected: 50 },
    { name: 'rounds to whole percent', completed: 1, total: 3, expected: 33 },
    {
      name: 'clamps a completed byte count above the total',
      completed: 200,
      total: 100,
      expected: 100,
    },
    { name: 'a negative total reports 0', completed: 10, total: -1, expected: 0 },
    { name: 'a negative completed count reports 0', completed: -10, total: 100, expected: 0 },
    { name: 'NaN reports 0', completed: Number.NaN, total: 100, expected: 0 },
    {
      name: 'an infinite total reports 0',
      completed: 10,
      total: Number.POSITIVE_INFINITY,
      expected: 0,
    },
  ])('$name', ({ completed, total, expected }) => {
    expect(progressPercent(completed, total)).toBe(expected);
  });
});

describe('setupErrorMessage', () => {
  it('prefers the app-authored sentence of a failed command', () => {
    const failure = new IpcError({
      code: 'E_INTERNAL',
      message: 'The local model server did not start.',
    });

    expect(setupErrorMessage(failure)).toBe('The local model server did not start.');
  });

  it('trims the command sentence and ignores surrounding whitespace', () => {
    const failure = { code: 'E_IO', message: '  The runtime could not be unpacked.  ' };

    expect(setupErrorMessage(failure)).toBe('The runtime could not be unpacked.');
  });

  it('falls back to the coded sentence for a plain Error', () => {
    const failure = new Error('upstream body that must not be shown');

    expect(setupErrorMessage(failure)).toBe(messageFor(failure));
    expect(setupErrorMessage(failure)).toContain('unexpected problem');
  });

  it('falls back to E_INTERNAL for a value that carries no code or message', () => {
    expect(setupErrorMessage(42)).toBe(messageFor(42));
    expect(setupErrorMessage(null)).toBe(messageFor(null));
  });
});

describe('approxModelDownloadBytes', () => {
  it.each([
    { model: 'qwen3:4b', expected: 2_500_000_000 },
    { model: 'qwen3:8b', expected: 5_200_000_000 },
    { model: 'gemma3:4b', expected: 3_300_000_000 },
    { model: 'llama3.2:3b', expected: 2_000_000_000 },
  ])('$model has an approximate download size', ({ model, expected }) => {
    expect(approxModelDownloadBytes(model)).toBe(expected);
  });

  it('trims the tag before looking it up', () => {
    expect(approxModelDownloadBytes('  qwen3:8b  ')).toBe(5_200_000_000);
  });

  it('returns null for a tag it does not know', () => {
    expect(approxModelDownloadBytes('custom:7b')).toBeNull();
  });

  it('returns null for an empty or blank tag', () => {
    expect(approxModelDownloadBytes('')).toBeNull();
    expect(approxModelDownloadBytes('   ')).toBeNull();
  });
});

describe('RUNTIME_ARCHIVE_FALLBACK_BYTES', () => {
  it('is the Windows x64 archive size used when the platform size is unknown', () => {
    expect(RUNTIME_ARCHIVE_FALLBACK_BYTES).toBe(1_618_522_644);
  });
});

describe('formatBytes', () => {
  it.each([
    { name: 'zero is 0 MB', bytes: 0, expected: '0 MB' },
    { name: 'a negative count is 0 MB', bytes: -1, expected: '0 MB' },
    { name: 'NaN is 0 MB', bytes: Number.NaN, expected: '0 MB' },
    { name: 'under a gigabyte is whole MB', bytes: 480_000_000, expected: '480 MB' },
    { name: 'one gigabyte keeps one decimal', bytes: 1_000_000_000, expected: '1.0 GB' },
    { name: '1.62e9 rounds to one decimal', bytes: 1_620_000_000, expected: '1.6 GB' },
  ])('$name', ({ bytes, expected }) => {
    expect(formatBytes(bytes)).toBe(expected);
  });
});

describe('archiveBytesFor', () => {
  it('uses the size the shell reports for this platform', () => {
    expect(archiveBytesFor(runtimeReady)).toBe(187_626_746);
  });

  it('falls back to the Windows archive when the shell reports 0', () => {
    expect(archiveBytesFor(runtimeIdle)).toBe(RUNTIME_ARCHIVE_FALLBACK_BYTES);
  });

  it('falls back to the Windows archive before the runtime read answers', () => {
    expect(archiveBytesFor(null)).toBe(RUNTIME_ARCHIVE_FALLBACK_BYTES);
  });
});

describe('approxSetupDiskGb', () => {
  it.each([
    { model: 'qwen3:4b', archiveBytes: 1_618_522_644, expected: 7 },
    { model: 'qwen3:8b', archiveBytes: 1_618_522_644, expected: 9 },
    { model: 'gemma3:4b', archiveBytes: 1_618_522_644, expected: 7 },
    { model: 'llama3.2:3b', archiveBytes: 1_618_522_644, expected: 6 },
    { model: '  qwen3:4b  ', archiveBytes: 1_618_522_644, expected: 7 },
  ])(
    '$model on a $archiveBytes-byte archive recommends $expected GB',
    ({ model, archiveBytes, expected }) => {
      expect(approxSetupDiskGb(model, archiveBytes)).toBe(expected);
    },
  );

  it('estimates less room for the smaller macOS archive', () => {
    expect(approxSetupDiskGb('qwen3:4b', 187_626_746)).toBe(5);
  });

  it('falls back to the Windows archive when the shell reports 0', () => {
    expect(approxSetupDiskGb('qwen3:4b', 0)).toBe(7);
  });

  it('returns null for an unknown tag', () => {
    expect(approxSetupDiskGb('custom:70b', 1_618_522_644)).toBeNull();
  });

  it('returns null for an empty or blank tag', () => {
    expect(approxSetupDiskGb('', 1_618_522_644)).toBeNull();
    expect(approxSetupDiskGb('   ', 1_618_522_644)).toBeNull();
  });
});
