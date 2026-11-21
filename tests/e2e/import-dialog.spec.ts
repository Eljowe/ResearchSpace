import { expect, test, type Page } from '@playwright/test';

/**
 * Import dialog wiring in browser mode (TASKS M1-08, M1-09).
 *
 * Unit tests cover the queue model, the native picker seam and the drop
 * payload handling, but they cannot click a button or send a trusted key press:
 * vitest runs in `node` with no DOM. These specs close that gap against the real
 * component tree — `Escape` and the ✕ must both close the dialog, browser mode
 * must keep its drop zone, Browse button and hidden file input, and the queue
 * must actually run (React StrictMode replays effects in dev, which used to
 * dispose the queue on mount and made every import do nothing).
 *
 * Fixtures are built in memory: `tests/fixtures/pdfs/` is gitignored, so the
 * spec must not need a downloaded PDF.
 *
 * Desktop drag and drop needs the Tauri webview and is covered by
 * `tests/unit/library/pdfDrop.test.ts`; desktop URL import is covered by the
 * Rust tests in `src-tauri/src/metadata/url.rs` and
 * `src-tauri/src/commands/import_queue.rs`.
 */

/** Collect uncaught page errors; each test asserts the list stayed empty. */
function trackPageErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  return errors;
}

function dialog(page: Page) {
  return page.getByRole('dialog', { name: 'Import papers' });
}

function queueSection(page: Page) {
  return dialog(page).getByRole('region', { name: 'Import queue' });
}

async function openImportDialog(page: Page): Promise<void> {
  await page.goto('/#/library');
  await page.locator('.page__actions').getByRole('button', { name: 'Import', exact: true }).click();
  await expect(dialog(page)).toBeVisible();
}

/**
 * A one-page text PDF, built here so the spec runs without the downloaded
 * fixtures. Classic xref layout with byte-accurate offsets; pdf.js reads it as
 * one text item of ~180 characters, which clears the low-text density check.
 */
function syntheticPdf(label: string): Uint8Array {
  const text = `Synthetic import fixture for ${label}. This page carries a usable text layer long enough to clear the low text density check that the import queue runs.`;
  const content = `BT /F1 12 Tf 72 720 Td (${text.replace(/[()\\]/g, '')}) Tj ET`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>',
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let body = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((object, index) => {
    offsets.push(body.length);
    body += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xrefStart = body.length;
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) body += `${String(offset).padStart(10, '0')} 00000 n \n`;
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;
  return new TextEncoder().encode(body);
}

/**
 * Playwright file payloads carry a Node `Buffer`; this tsconfig omits Node
 * types, so the runtime constructor is read through a structural type.
 */
const NodeBuffer = (globalThis as unknown as { Buffer: { from(data: Uint8Array): Uint8Array } })
  .Buffer;

function pdfPayload(name: string) {
  return { name, mimeType: 'application/pdf', buffer: NodeBuffer.from(syntheticPdf(name)) };
}

async function createProject(page: Page, name: string): Promise<void> {
  await page.getByRole('button', { name: /^Project:/ }).click();
  await page.getByRole('button', { name: 'New project…' }).click();
  const form = page.getByRole('form', { name: 'New project' });
  await form.getByRole('textbox', { name: 'New project' }).fill(name);
  await form.getByRole('button', { name: 'Create', exact: true }).click();
}

async function chooseProject(page: Page, name: string): Promise<void> {
  await page.getByRole('button', { name: /^Project:/ }).click();
  await page
    .getByRole('listbox', { name: 'Projects' })
    .getByRole('option', { name: new RegExp(`^${name}`) })
    .click();
}

/**
 * Empties the browser project store behind the live snapshot, which makes the
 * next membership write fail with `E_NOT_FOUND`. The module is imported from
 * the dev server, so it is the same instance the app uses.
 */
async function removeBrowserProjects(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const modulePath = '/src/services/projects.ts';
    const projects = (await import(/* @vite-ignore */ modulePath)) as {
      resetBrowserProjects: () => void;
    };
    projects.resetBrowserProjects();
  });
}

test('Escape closes the import dialog', async ({ page }) => {
  const errors = trackPageErrors(page);

  await openImportDialog(page);

  // No target: the dialog takes focus on open, so the key lands there.
  await page.keyboard.press('Escape');
  await expect(dialog(page)).toHaveCount(0);

  expect(errors, `pageerror: ${errors.join(' | ')}`).toEqual([]);
});

test('Escape closes the import dialog with focus in the URL field', async ({ page }) => {
  const errors = trackPageErrors(page);

  await openImportDialog(page);
  await dialog(page).getByRole('tab', { name: 'URL' }).click();

  const url = dialog(page).getByRole('textbox', { name: 'PDF or article URL' });
  await url.fill('https://example.org/paper.pdf');
  await expect(url).toBeFocused();

  await page.keyboard.press('Escape');
  await expect(dialog(page)).toHaveCount(0);

  expect(errors, `pageerror: ${errors.join(' | ')}`).toEqual([]);
});

test('the close button closes the import dialog', async ({ page }) => {
  const errors = trackPageErrors(page);

  await openImportDialog(page);

  await page.getByRole('button', { name: 'Close import dialog' }).click();
  await expect(dialog(page)).toHaveCount(0);

  expect(errors, `pageerror: ${errors.join(' | ')}`).toEqual([]);
});

test('browser mode keeps the drop zone, Browse and the hidden file input', async ({ page }) => {
  const errors = trackPageErrors(page);

  await openImportDialog(page);

  await expect(dialog(page).getByText('Drop PDFs here, or browse')).toBeVisible();

  const input = dialog(page).locator('input[type="file"]');
  await expect(input).toHaveCount(1);

  const chooser = page.waitForEvent('filechooser');
  await dialog(page).getByRole('button', { name: 'Browse…' }).click();
  const picker = await chooser;

  expect(picker.isMultiple()).toBe(true);
  expect(await picker.element().getAttribute('accept')).toContain('pdf');

  expect(errors, `pageerror: ${errors.join(' | ')}`).toEqual([]);
});

test('a picked PDF is queued and reaches Imported', async ({ page }) => {
  // Browser-mode import stores the bytes in memory and then runs pdf.js
  // extraction for the density check, so the row settles after the click.
  test.setTimeout(90_000);
  const errors = trackPageErrors(page);

  await openImportDialog(page);
  await dialog(page).locator('input[type="file"]').setInputFiles(pdfPayload('synthetic.pdf'));

  const queue = queueSection(page);
  const row = queue.getByRole('listitem').filter({ hasText: 'synthetic.pdf' });
  await expect(row).toBeVisible({ timeout: 10_000 });
  await expect(row.getByText('Imported', { exact: true })).toBeVisible({ timeout: 60_000 });
  await expect(queue.getByRole('status')).toHaveText('1 imported');

  expect(errors, `pageerror: ${errors.join(' | ')}`).toEqual([]);
});

test('two picked PDFs both import, one after the other', async ({ page }) => {
  // Second-file regression: the queue used to release the bytes of every row
  // that was not yet working, so the second file fell through to the desktop
  // import path with its file name as a path and never settled.
  test.setTimeout(120_000);
  const errors = trackPageErrors(page);

  await openImportDialog(page);
  await dialog(page)
    .locator('input[type="file"]')
    .setInputFiles([pdfPayload('first.pdf'), pdfPayload('second.pdf')]);

  const queue = queueSection(page);
  await expect(queue.getByRole('listitem')).toHaveCount(2, { timeout: 10_000 });
  await expect(queue.getByRole('status')).toHaveText('2 imported', { timeout: 90_000 });
  await expect(queue.getByText('Imported', { exact: true })).toHaveCount(2);

  expect(errors, `pageerror: ${errors.join(' | ')}`).toEqual([]);
});

test('a URL is queued and fails with the desktop-only reason in browser mode', async ({ page }) => {
  const errors = trackPageErrors(page);
  // Browser mode must never fetch the URL; the row fails locally instead.
  const fetched: string[] = [];
  page.on('request', (request) => {
    if (request.url().includes('aaltodoc.aalto.fi')) fetched.push(request.url());
  });

  await openImportDialog(page);
  await dialog(page).getByRole('tab', { name: 'URL' }).click();
  await dialog(page)
    .getByRole('textbox', { name: 'PDF or article URL' })
    .fill(
      'https://aaltodoc.aalto.fi/server/api/core/bitstreams/d2aaa0f5-4d76-4342-8472-2694f68faabe/content',
    );
  await dialog(page).getByRole('button', { name: 'Add to queue' }).click();

  const queue = queueSection(page);
  const row = queue
    .getByRole('listitem')
    .filter({ hasText: 'd2aaa0f5-4d76-4342-8472-2694f68faabe' });
  await expect(row).toBeVisible({ timeout: 5_000 });
  await expect(row.getByText('Failed', { exact: true })).toBeVisible({ timeout: 10_000 });
  await expect(row).toContainText('Needs attention');
  await expect(row).toContainText('E_VALIDATION');
  // The dialog documents the browser limitation next to the URL field.
  await expect(
    dialog(page).getByText(
      'URL import needs the desktop app; the job will be marked failed with that reason.',
    ),
  ).toBeVisible();
  // The failure is also visible on the page, not only inside the dialog.
  await expect(page.getByText('content: Needs attention.')).toBeVisible();
  expect(fetched, `browser mode fetched ${fetched.join(', ')}`).toEqual([]);

  expect(errors, `pageerror: ${errors.join(' | ')}`).toEqual([]);
});

test('a filing failure that settles after the dialog closes stays on the page', async ({
  page,
}) => {
  test.setTimeout(90_000);
  const errors = trackPageErrors(page);

  await page.goto('/#/library');
  await createProject(page, 'Thesis');
  await page.locator('.page__actions').getByRole('button', { name: 'Import', exact: true }).click();
  await expect(dialog(page)).toBeVisible();
  await removeBrowserProjects(page);

  await dialog(page).locator('input[type="file"]').setInputFiles(pdfPayload('after-close.pdf'));
  // Close while the row is still in flight; the import and the membership
  // attempt finish without the dialog, so the page must carry the notice.
  await expect(queueSection(page).getByRole('listitem')).toHaveCount(1, { timeout: 10_000 });
  await dialog(page).getByRole('button', { name: 'Close import dialog' }).click();
  await expect(dialog(page)).toHaveCount(0);

  const problem =
    'after-close.pdf imported, but it could not be added to Thesis (E_NOT_FOUND). Add it to the project from the library.';
  await expect(page.getByText(problem)).toBeVisible({ timeout: 60_000 });

  expect(errors, `pageerror: ${errors.join(' | ')}`).toEqual([]);
});

test('a non-PDF upload is skipped with a notice and no queue row', async ({ page }) => {
  const errors = trackPageErrors(page);

  await openImportDialog(page);
  await dialog(page)
    .locator('input[type="file"]')
    .setInputFiles({
      name: 'notes.txt',
      mimeType: 'text/plain',
      buffer: NodeBuffer.from(new TextEncoder().encode('not a pdf')),
    });

  await expect(dialog(page).getByRole('alert')).toContainText('Only PDF files can be imported');

  const queue = queueSection(page);
  await expect(queue.getByRole('listitem')).toHaveCount(0);
  await expect(queue.getByRole('status')).toHaveText('Nothing queued yet.');

  expect(errors, `pageerror: ${errors.join(' | ')}`).toEqual([]);
});

test('a file dropped on the library is queued exactly once and lands in the list', async ({
  page,
}) => {
  // The drop opens the dialog with `initialFiles`. StrictMode replays the effect
  // that queues them, so this pins exactly-once and the list refresh together.
  test.setTimeout(90_000);
  const errors = trackPageErrors(page);

  await page.goto('/#/library');
  const dataTransfer = await page.evaluateHandle(
    (bytes) => {
      const file = new File([new Uint8Array(bytes)], 'dropped.pdf', { type: 'application/pdf' });
      const drop = new DataTransfer();
      drop.items.add(file);
      return drop;
    },
    Array.from(syntheticPdf('dropped.pdf')),
  );
  await page.locator('main.content > .page').dispatchEvent('drop', { dataTransfer });

  await expect(dialog(page)).toBeVisible();
  const queue = queueSection(page);
  await expect(queue.getByRole('listitem')).toHaveCount(1);
  await expect(queue.getByRole('status')).toHaveText('1 imported', { timeout: 60_000 });

  await dialog(page).getByRole('button', { name: 'Close import dialog' }).click();
  await expect(dialog(page)).toHaveCount(0);
  // Six seeded papers plus the dropped one, and not seven from a double enqueue.
  await expect(page.locator('tbody tr.library-row')).toHaveCount(7);
  await expect(page.getByRole('link', { name: 'Imported PDF' })).toBeVisible();

  expect(errors, `pageerror: ${errors.join(' | ')}`).toEqual([]);
});

test('an import joins the selected project and appears in the scoped library', async ({ page }) => {
  test.setTimeout(90_000);
  const errors = trackPageErrors(page);

  await page.goto('/#/library');
  await createProject(page, 'Thesis');
  await expect(page.getByText('This project has no papers yet')).toBeVisible();

  await page.locator('.page__actions').getByRole('button', { name: 'Import', exact: true }).click();
  await expect(dialog(page)).toBeVisible();
  const project = dialog(page).getByRole('combobox', { name: 'Import into' });
  await expect(project.locator('option:checked')).toHaveText('Thesis');

  await dialog(page).locator('input[type="file"]').setInputFiles(pdfPayload('project-paper.pdf'));
  await expect(queueSection(page).getByRole('status')).toHaveText('1 imported', {
    timeout: 60_000,
  });

  await dialog(page).getByRole('button', { name: 'Close import dialog' }).click();
  await expect(dialog(page)).toHaveCount(0);
  // Membership and the list refresh must both have landed: the paper is scoped
  // to Thesis, so exactly one row and one session source show.
  await expect(page.locator('tbody tr.library-row')).toHaveCount(1, { timeout: 15_000 });
  await expect(page.getByRole('link', { name: 'Imported PDF' })).toBeVisible();
  await expect(page.getByText('1 shown · 1 in this session')).toBeVisible();

  expect(errors, `pageerror: ${errors.join(' | ')}`).toEqual([]);
});

test('rows queued for a project keep it when the picker changes before they finish', async ({
  page,
}) => {
  // Both files are queued in one batch. Changing "Import into" after the rows
  // appear used to move every still-running row because the target was read at
  // finish time; each job must keep the project it was queued with.
  test.setTimeout(120_000);
  const errors = trackPageErrors(page);

  await page.goto('/#/library');
  await createProject(page, 'Thesis');
  await createProject(page, 'Grant');
  await chooseProject(page, 'Thesis');
  await expect(page.getByText('This project has no papers yet')).toBeVisible();

  await page.locator('.page__actions').getByRole('button', { name: 'Import', exact: true }).click();
  await expect(dialog(page)).toBeVisible();
  const project = dialog(page).getByRole('combobox', { name: 'Import into' });
  await expect(project.locator('option:checked')).toHaveText('Thesis');

  await dialog(page)
    .locator('input[type="file"]')
    .setInputFiles([pdfPayload('kept-first.pdf'), pdfPayload('kept-second.pdf')]);
  const queue = queueSection(page);
  await expect(queue.getByRole('listitem')).toHaveCount(2, { timeout: 10_000 });

  // The second row cannot have started while the first is in flight.
  await project.selectOption({ label: 'Grant' });
  await expect(queue.getByRole('status')).toHaveText('2 imported', { timeout: 90_000 });

  await dialog(page).getByRole('button', { name: 'Close import dialog' }).click();
  await expect(dialog(page)).toHaveCount(0);
  // The active project stayed Thesis, and both queued rows must have landed there.
  await expect(page.locator('tbody tr.library-row')).toHaveCount(2, { timeout: 15_000 });

  await chooseProject(page, 'Grant');
  await expect(page.locator('tbody tr.library-row')).toHaveCount(0, { timeout: 15_000 });

  expect(errors, `pageerror: ${errors.join(' | ')}`).toEqual([]);
});

test('a project filing failure is visible in the dialog and kept on the page', async ({ page }) => {
  test.setTimeout(90_000);
  const errors = trackPageErrors(page);

  await page.goto('/#/library');
  await createProject(page, 'Thesis');
  await page.locator('.page__actions').getByRole('button', { name: 'Import', exact: true }).click();
  await expect(dialog(page)).toBeVisible();

  // The snapshot still offers Thesis, but the store behind it is empty, so the
  // post-import membership write fails with E_NOT_FOUND.
  await removeBrowserProjects(page);
  await dialog(page).locator('input[type="file"]').setInputFiles(pdfPayload('unfiled.pdf'));

  const problem =
    'unfiled.pdf imported, but it could not be added to Thesis (E_NOT_FOUND). Add it to the project from the library.';
  await expect(queueSection(page).getByRole('status')).toHaveText('1 imported', {
    timeout: 60_000,
  });
  // The page notice is behind the modal, so the dialog must carry it too.
  await expect(dialog(page).getByRole('alert')).toContainText(problem);

  await dialog(page).getByRole('button', { name: 'Close import dialog' }).click();
  await expect(dialog(page)).toHaveCount(0);
  // The import is kept and the page notice survives the closing dialog.
  await expect(page.getByText(problem)).toBeVisible();

  expect(errors, `pageerror: ${errors.join(' | ')}`).toEqual([]);
});
