import { expect, test, type Page } from '@playwright/test';

/**
 * A dialog owns the shell's keyboard shortcuts while it is open.
 *
 * Ctrl+K used to move focus to the search box behind an open dialog; now the
 * shell ignores it while anything sits on the dialog stack. A popover open
 * above the page (project chip, model menu) also closes when a dialog appears,
 * so it cannot float over the dialog's backdrop.
 *
 * The dialog used here is the library's export dialog; the popover is closed by
 * an import, which a drop opens without an outside pointerdown that would close
 * the popover by itself.
 */

/** Collect uncaught page errors; the test asserts the list stayed empty. */
function trackPageErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  return errors;
}

async function openLibrary(page: Page): Promise<void> {
  await page.goto('/#/library');
  await expect(page.locator('tbody tr.library-row').first()).toBeVisible({ timeout: 60_000 });
}

/**
 * A one-page text PDF, built here so the spec runs without the downloaded
 * fixtures (`tests/fixtures/pdfs/` is gitignored). Same layout as
 * `import-dialog.spec.ts`: classic xref with byte-accurate offsets, long enough
 * to clear the low-text-density check.
 */
function syntheticPdf(label: string): Uint8Array {
  const text = `Synthetic popover fixture for ${label}. This page carries a usable text layer long enough to clear the low text density check that the import queue runs.`;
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

/** Drops a PDF on the library, which opens the import dialog. */
async function dropPdfOnLibrary(page: Page, name: string): Promise<void> {
  const dataTransfer = await page.evaluateHandle(
    ({ bytes, fileName }) => {
      const file = new File([new Uint8Array(bytes)], fileName, { type: 'application/pdf' });
      const drop = new DataTransfer();
      drop.items.add(file);
      return drop;
    },
    { bytes: Array.from(syntheticPdf(name)), fileName: name },
  );
  await page.locator('main.content > .page').dispatchEvent('drop', { dataTransfer });
}

test('Ctrl+K leaves an open dialog alone and works once it closes', async ({ page }) => {
  test.setTimeout(120_000);
  const errors = trackPageErrors(page);
  await openLibrary(page);

  const search = page.getByRole('search').getByRole('searchbox');

  await page.locator('.page__actions').getByRole('button', { name: 'Export', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Export references' });
  await expect(dialog).toBeVisible();

  await page.keyboard.press('Control+k');
  await expect(dialog).toBeVisible();
  await expect(search).not.toBeFocused();
  await expect
    .poll(() => page.evaluate(() => document.activeElement?.closest('[role="dialog"]') !== null))
    .toBe(true);

  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);

  // With nothing on the stack the shortcut works again.
  await page.keyboard.press('Control+k');
  await expect(search).toBeFocused();

  expect(errors, `pageerror: ${errors.join(' | ')}`).toEqual([]);
});

test('an opening dialog closes an open project or model menu', async ({ page }) => {
  test.setTimeout(120_000);
  const errors = trackPageErrors(page);
  await openLibrary(page);

  const importDialog = page.getByRole('dialog', { name: 'Import papers' });

  // Project menu: a drop opens the import dialog without a pointerdown.
  await page.getByRole('button', { name: /^Project:/ }).click();
  const projectMenu = page.getByRole('dialog', { name: 'Project menu' });
  await expect(projectMenu).toBeVisible();

  await dropPdfOnLibrary(page, 'popover-project.pdf');
  await expect(importDialog).toBeVisible();
  await expect(projectMenu).toHaveCount(0);
  await expect(page.getByRole('button', { name: /^Project:/ })).toHaveAttribute(
    'aria-expanded',
    'false',
  );

  await page.getByRole('button', { name: 'Close import dialog' }).click();
  await expect(importDialog).toHaveCount(0);

  // Model menu: the same contract through the same dialog stack.
  await page.getByRole('button', { name: /^Model:/ }).click();
  const modelMenu = page.getByRole('dialog', { name: 'Model menu' });
  await expect(modelMenu).toBeVisible();

  await dropPdfOnLibrary(page, 'popover-model.pdf');
  await expect(importDialog).toBeVisible();
  await expect(modelMenu).toHaveCount(0);
  await expect(page.getByRole('button', { name: /^Model:/ })).toHaveAttribute(
    'aria-expanded',
    'false',
  );

  expect(errors, `pageerror: ${errors.join(' | ')}`).toEqual([]);
});
