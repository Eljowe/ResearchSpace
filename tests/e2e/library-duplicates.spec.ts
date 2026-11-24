import { expect, test, type Page } from '@playwright/test';

/**
 * Find duplicates in browser mode (TASKS M1-03).
 *
 * A browser has no byte store, so the scan groups the session library by DOI.
 * Until now the scan refused outside the desktop shell, which left the merge
 * dialog and its transaction undriven through the UI; these flows drive them.
 */

const ATTENTION_TITLE = 'Attention Is All You Need';
const RAG_TITLE = 'Retrieval-Augmented Generation for Knowledge-Intensive NLP Tasks';
const SHARED_DOI = '10.5555/dupe-e2e';
const PAIR_TITLES = new RegExp(`${ATTENTION_TITLE}|${RAG_TITLE}`);

function trackPageErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  return errors;
}

/** Sets one DOI through the metadata editor and waits for the save to land. */
async function setDoi(page: Page, title: string, doi: string): Promise<void> {
  const row = page.locator('tbody tr.library-row').filter({ hasText: title });
  await row.getByRole('button', { name: 'Edit metadata' }).click();

  const inspector = page.locator('.library-inspector');
  await expect(inspector).toBeVisible();

  const form = inspector.locator('form.metadata-form');
  await form.getByLabel('DOI', { exact: true }).fill(doi);
  await page.getByRole('button', { name: 'Save metadata' }).click();

  // The form's own saved line proves this save finished; the page notice may
  // still be showing the previous row's identical text.
  await expect(inspector.getByText(/^Saved\. Cite key:/)).toBeVisible();
  await expect(page.getByText(/^Metadata saved\./).first()).toBeVisible();
}

test('a shared DOI is found and merged', async ({ page }) => {
  test.setTimeout(90_000);
  const errors = trackPageErrors(page);

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/#/library');
  await expect(page.locator('tbody tr.library-row').first()).toBeVisible();

  await setDoi(page, ATTENTION_TITLE, SHARED_DOI);
  await setDoi(page, RAG_TITLE, SHARED_DOI);

  await page.getByRole('button', { name: 'Find duplicates' }).click();

  const dialog = page.getByRole('dialog', { name: /Duplicate papers found/ });
  await expect(dialog).toBeVisible();

  const kept = dialog.getByRole('radio');
  await expect(kept).toHaveCount(2);
  await expect(kept.first()).toBeChecked();

  await dialog.getByRole('button', { name: 'Merge', exact: true }).click();
  await expect(dialog.getByText('The duplicate was merged.')).toBeVisible();
  await expect(page.getByText('Duplicate merged into the kept paper.')).toBeVisible();

  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(dialog).toHaveCount(0);

  // Exactly one of the pair survives the merge.
  await expect(page.locator('tbody tr.library-row').filter({ hasText: PAIR_TITLES })).toHaveCount(
    1,
  );

  expect(errors, `pageerror: ${errors.join(' | ')}`).toEqual([]);
});

test('a clean library reports no duplicates', async ({ page }) => {
  test.setTimeout(90_000);
  const errors = trackPageErrors(page);

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/#/library');
  await expect(page.locator('tbody tr.library-row').first()).toBeVisible();

  await page.getByRole('button', { name: 'Find duplicates' }).click();

  await expect(page.getByText(/^No duplicates found\./)).toBeVisible();
  await expect(page.getByRole('dialog', { name: /Duplicate papers found/ })).toHaveCount(0);

  expect(errors, `pageerror: ${errors.join(' | ')}`).toEqual([]);
});
