import { expect, test, type Page } from '@playwright/test';

/**
 * Browser-mode e2e for the reader chooser: `/reader` without an id must ask
 * which paper to open instead of rendering the seeded demo article. The list
 * comes from the in-memory repository, so the seeded titles are present.
 */

/** Collect uncaught page errors; each test asserts the list stayed empty. */
function trackPageErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  return errors;
}

test('reader chooser lists the seeded papers and opens one', async ({ page }) => {
  const errors = trackPageErrors(page);

  await page.goto('/#/reader');

  await expect(page.getByRole('heading', { name: 'Open a paper' })).toBeVisible();
  await expect(
    page.getByRole('button', { name: /Sparse Routing in Transformer Language Models/ }),
  ).toBeVisible();
  await expect(page.getByRole('button', { name: /Attention Is All You Need/ })).toBeVisible();

  // It is a chooser, not a document: no article title and no brief pane.
  await expect(page.locator('.doc__title')).toHaveCount(0);
  await expect(page.locator('.reader-brief')).toHaveCount(0);

  // Typing filters by title, then the first remaining row opens the paper.
  const search = page.getByRole('searchbox', { name: 'Filter papers' });
  await search.fill('sparse');

  await expect(page.locator('.reader-select__row')).toHaveCount(1);
  await expect(page.locator('.reader-select__row')).toContainText(
    'Sparse Routing in Transformer Language Models',
  );

  await page.locator('.reader-select__row').first().click();

  await expect(page).toHaveURL(/#\/reader\/src-001$/);
  await expect(page.locator('.reader-doc')).toBeVisible();

  expect(errors, `pageerror: ${errors.join(' | ')}`).toEqual([]);
});

test('reader chooser shows the no-match state and clears it', async ({ page }) => {
  const errors = trackPageErrors(page);

  await page.goto('/#/reader');

  const search = page.getByRole('searchbox', { name: 'Filter papers' });
  await search.fill('no such paper');

  await expect(page.getByText('No papers match “no such paper”.')).toBeVisible();

  await page.getByRole('button', { name: 'Clear search' }).click();

  await expect(search).toHaveValue('');
  await expect(page.locator('.reader-select__row').first()).toBeVisible();

  expect(errors, `pageerror: ${errors.join(' | ')}`).toEqual([]);
});
