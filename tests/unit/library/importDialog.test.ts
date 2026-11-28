/**
 * Import dialog rendered contract (TASKS M1-08).
 *
 * This repository has no DOM test environment (`vitest` runs in `node` and has
 * no Testing Library), so clicks, key presses and drops cannot be driven here.
 * The behaviour behind them is covered at its seams: `pdfDrop.test.ts` for the
 * desktop drop payloads and `filePicker.test.ts` for the native picker, plus
 * `importQueueModel.test.ts` for `parsePathList`.
 *
 * What is left is the markup the user sees, rendered with `renderToStaticMarkup`:
 * desktop offers Browse next to the drop zone with a multi-line path field, and
 * browser mode keeps its hidden file input instead.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

const { runtime, projects } = vi.hoisted(() => ({
  runtime: { desktop: true },
  projects: vi.fn(),
}));

vi.mock('../../../src/services/ipc', () => ({
  isTauriRuntime: () => runtime.desktop,
  invoke: vi.fn(),
}));
vi.mock('../../../src/features/projects/projectStore', () => ({
  useProjects: projects,
  refreshProjects: vi.fn(),
}));

import ImportDialog from '../../../src/features/library/ImportDialog';

function renderDialog(): string {
  return renderToStaticMarkup(createElement(ImportDialog, { onClose: () => undefined }));
}

describe('ImportDialog markup', () => {
  beforeEach(() => {
    runtime.desktop = true;
    projects.mockReturnValue({
      projects: [],
      activeProjectId: null,
      activeMembers: null,
      membersStatus: 'ready',
    });
  });

  it('offers Browse next to the drop zone on desktop', () => {
    const html = renderDialog();

    expect(html).toContain('Drop PDFs here, or browse');
    expect(html).toContain('Browse…');
    expect(html).not.toContain('type="file"');
  });

  it('keeps a multi-line class on the desktop path field', () => {
    const html = renderDialog();

    expect(html).toContain('<textarea');
    expect(html).toContain('class="input import-paths"');
    expect(html).toContain('PDF paths');
  });

  it('puts a labelled icon close button in the header', () => {
    const html = renderDialog();

    expect(html).toContain('aria-label="Close import dialog"');
    expect(html).toContain('class="import-dialog__close"');
    // The odd page-header text button is gone.
    expect(html).not.toContain('class="page__head"');
  });

  it('keeps the hidden file input flow in browser mode', () => {
    runtime.desktop = false;
    const html = renderDialog();

    expect(html).toContain('type="file"');
    expect(html).toContain('Browse…');
    expect(html).not.toContain('import-paths');
  });
});
