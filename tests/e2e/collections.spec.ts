import { expect, test, type Page } from '@playwright/test';

/**
 * Collections journey in browser mode (audit fix C).
 *
 * Creating a collection used to switch the table to its empty view with no row
 * to act on, and returning to All papers cleared the filing target, so a
 * collection could never be filled. This spec follows the whole path: create,
 * file from All papers, open (one paper and count 1), remove (empty state with
 * Add papers), then file a second paper from that empty state.
 */

const FIRST =
  'Switch Transformers: Scaling to Trillion Parameter Models with Simple and Efficient Sparsity';
const SECOND = 'Retrieval-Augmented Generation for Knowledge-Intensive NLP Tasks';

function trackPageErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  return errors;
}

async function createCollection(page: Page, name: string): Promise<void> {
  await page.getByRole('textbox', { name: 'New collection' }).fill(name);
  await page.getByRole('button', { name: 'Create', exact: true }).click();
}

test('a collection is filled, opened, emptied and filled again from its empty state', async ({
  page,
}) => {
  const errors = trackPageErrors(page);
  await page.goto('/#/library');

  await createCollection(page, 'Reading');
  const emptyState = page.locator('.table-wrap .empty').filter({ hasText: 'has no papers yet' });
  await expect(emptyState).toBeVisible();
  await expect(page.getByRole('button', { name: 'Add papers' })).toBeVisible();

  // The create flow no longer strands the user in the empty view: Add papers
  // returns to All papers and keeps the new collection as the filing target.
  await page.getByRole('button', { name: 'Add papers' }).click();
  await expect(page.locator('tbody tr.library-row')).toHaveCount(6);
  await expect(page.getByText(/Filing into/)).toBeVisible();

  await page.getByRole('button', { name: `Add ${FIRST} to Reading` }).click();
  await expect(page.getByText('Added to "Reading".')).toBeVisible();

  const collections = page.getByRole('region', { name: 'Collections' });
  await expect(collections.getByRole('button', { name: /^Reading/ })).toContainText('1');
  await collections.getByRole('button', { name: /^Reading/ }).click();

  await expect(page.locator('tbody tr.library-row')).toHaveCount(1);
  await expect(page.getByRole('link', { name: FIRST })).toBeVisible();
  await expect(page.getByText('1 paper in "Reading"')).toBeVisible();

  // Removing the member keeps the view and target in step: empty state again.
  await page.getByRole('button', { name: `Remove ${FIRST} from Reading` }).click();
  await expect(emptyState).toBeVisible();
  await expect(page.getByRole('button', { name: 'Add papers' })).toBeVisible();
  await expect(collections.getByRole('button', { name: /^Reading/ })).toContainText('0');

  // The empty state's Add papers keeps the target, so the second paper can be
  // filed without first re-selecting the collection.
  await page.getByRole('button', { name: 'Add papers' }).click();
  await page.getByRole('button', { name: `Add ${SECOND} to Reading` }).click();
  await expect(page.getByText('Added to "Reading".')).toBeVisible();

  await collections.getByRole('button', { name: /^Reading/ }).click();
  await expect(page.locator('tbody tr.library-row')).toHaveCount(1);
  await expect(page.getByRole('link', { name: SECOND })).toBeVisible();
  await expect(page.getByText('1 paper in "Reading"')).toBeVisible();

  expect(errors, `pageerror: ${errors.join(' | ')}`).toEqual([]);
});
