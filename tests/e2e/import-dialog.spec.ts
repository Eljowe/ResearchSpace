import { expect, test, type Page } from '@playwright/test';

/**
 * Import dialog wiring in browser mode (TASKS M1-08).
 *
 * Unit tests cover the queue model, the native picker seam and the drop
 * payload handling, but they cannot click a button or send a trusted key press:
 * vitest runs in `node` with no DOM. These specs close that gap against the real
 * component tree — `Escape` and the ✕ must both close the dialog, and browser
 * mode must keep its drop zone, Browse button and hidden file input.
 *
 * Desktop drag and drop needs the Tauri webview and is covered by
 * `tests/unit/library/pdfDrop.test.ts`.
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

async function openImportDialog(page: Page): Promise<void> {
  await page.goto('/#/library');
  await page.getByRole('button', { name: 'Import', exact: true }).click();
  await expect(dialog(page)).toBeVisible();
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
