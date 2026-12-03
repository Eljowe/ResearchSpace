/**
 * Shared drag-and-drop wiring (TASKS M1-08). An OS drop cannot be simulated in
 * a unit test, so the payload handler is driven directly: the default
 * subscription is mocked at `@tauri-apps/api/webview`, and the drop outcomes
 * prove what the dialog and the Library page do with PDFs, non-PDFs and leaves.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const { getCurrentWebviewMock } = vi.hoisted(() => ({ getCurrentWebviewMock: vi.fn() }));

vi.mock('@tauri-apps/api/webview', () => ({ getCurrentWebview: getCurrentWebviewMock }));

import {
  classifyDrop,
  listenForPdfDrops,
  skippedDropText,
  type DropOutcome,
} from '../../../src/features/library/pdfDrop';

type PayloadHandler = (event: { payload: unknown }) => void;

/** Registers a fake webview that records the handler the module subscribes. */
function stubWebview(): {
  send: (payload: unknown) => void;
  off: ReturnType<typeof vi.fn>;
  handlerCount: () => number;
} {
  const off = vi.fn();
  let handler: PayloadHandler | undefined;
  let registrations = 0;

  getCurrentWebviewMock.mockReturnValue({
    onDragDropEvent: (next: PayloadHandler) => {
      registrations += 1;
      handler = next;
      return Promise.resolve(off);
    },
  });

  return {
    off,
    handlerCount: () => registrations,
    send: (payload) => handler?.({ payload }),
  };
}

describe('classifyDrop', () => {
  it.each<{ label: string; payload: unknown; expected: DropOutcome }>([
    {
      label: 'one PDF',
      payload: { type: 'drop', paths: ['C:\\papers\\attention.pdf'] },
      expected: { kind: 'drop', paths: ['C:\\papers\\attention.pdf'], skipped: 0 },
    },
    {
      label: 'several PDFs among other files',
      payload: {
        type: 'drop',
        paths: ['C:\\papers\\attention.pdf', 'C:\\papers\\notes.txt', 'C:\\papers\\ResNet.PDF'],
      },
      expected: {
        kind: 'drop',
        paths: ['C:\\papers\\attention.pdf', 'C:\\papers\\ResNet.PDF'],
        skipped: 1,
      },
    },
    {
      label: 'a dropped folder',
      payload: { type: 'drop', paths: ['C:\\papers\\'] },
      expected: { kind: 'drop', paths: [], skipped: 1 },
    },
    {
      label: 'a drop without paths',
      payload: { type: 'drop', paths: [] },
      expected: { kind: 'drop', paths: [], skipped: 0 },
    },
    {
      label: 'entering the drop area',
      payload: { type: 'enter', paths: ['C:\\papers\\attention.pdf'] },
      expected: { kind: 'dragging' },
    },
    {
      label: 'hovering over the drop area',
      payload: { type: 'over', paths: ['C:\\papers\\attention.pdf'] },
      expected: { kind: 'dragging' },
    },
    {
      label: 'leaving the drop area',
      payload: { type: 'leave' },
      expected: { kind: 'idle' },
    },
    {
      label: 'a malformed payload',
      payload: 'not-an-event',
      expected: { kind: 'idle' },
    },
    {
      label: 'a payload without a type',
      payload: { paths: ['C:\\papers\\attention.pdf'] },
      expected: { kind: 'idle' },
    },
  ])('reads $label', ({ payload, expected }) => {
    expect(classifyDrop(payload)).toEqual(expected);
  });
});

describe('skippedDropText', () => {
  it.each<{ label: string; skipped: number; expected: string | null }>([
    {
      label: 'nothing skipped',
      skipped: 0,
      expected: null,
    },
    {
      label: 'one skipped item',
      skipped: 1,
      expected: 'Only PDF files can be imported; 1 dropped item was skipped.',
    },
    {
      label: 'several skipped items, such as a folder and a text file',
      skipped: 3,
      expected: 'Only PDF files can be imported; 3 dropped items were skipped.',
    },
  ])('words $label', ({ skipped, expected }) => {
    expect(skippedDropText(skipped)).toBe(expected);
  });
});

describe('listenForPdfDrops', () => {
  beforeEach(() => {
    getCurrentWebviewMock.mockReset();
  });

  it('subscribes to the webview and reports dropped PDF paths', async () => {
    const webview = stubWebview();
    const onOutcome = vi.fn<(outcome: DropOutcome) => void>();

    const off = await listenForPdfDrops(onOutcome);
    webview.send({ type: 'drop', paths: ['C:\\papers\\attention.pdf'] });

    expect(webview.handlerCount()).toBe(1);
    expect(onOutcome).toHaveBeenCalledWith({
      kind: 'drop',
      paths: ['C:\\papers\\attention.pdf'],
      skipped: 0,
    });

    off();
    expect(webview.off).toHaveBeenCalledTimes(1);
  });

  it('reports the dragged state and clears it again on leave', async () => {
    const webview = stubWebview();
    const onOutcome = vi.fn<(outcome: DropOutcome) => void>();

    await listenForPdfDrops(onOutcome);
    webview.send({ type: 'enter', paths: [] });
    webview.send({ type: 'leave' });

    expect(onOutcome.mock.calls).toEqual([[{ kind: 'dragging' }], [{ kind: 'idle' }]]);
  });

  it('rejects when the subscription cannot be registered', async () => {
    getCurrentWebviewMock.mockReturnValue({
      onDragDropEvent: () => Promise.reject(new Error('capability refused')),
    });

    await expect(listenForPdfDrops(vi.fn())).rejects.toThrow('capability refused');
  });

  it('uses an injected subscription instead of the webview module', async () => {
    const onOutcome = vi.fn<(outcome: DropOutcome) => void>();
    const off = vi.fn();
    let onPayload: ((payload: unknown) => void) | undefined;
    const subscribe = vi.fn((next: (payload: unknown) => void) => {
      onPayload = next;
      return Promise.resolve(off);
    });

    const unlisten = await listenForPdfDrops(onOutcome, subscribe);
    onPayload?.({ type: 'drop', paths: ['C:\\papers\\a.pdf', 'b.txt'] });

    expect(getCurrentWebviewMock).not.toHaveBeenCalled();
    expect(onOutcome).toHaveBeenCalledWith({
      kind: 'drop',
      paths: ['C:\\papers\\a.pdf'],
      skipped: 1,
    });
    unlisten();
    expect(off).toHaveBeenCalledTimes(1);
  });
});
