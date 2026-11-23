import { expect, test, type Page } from '@playwright/test';

/**
 * The reader chooser follows the project scope (TASKS M7-07).
 *
 * Browser mode starts with no projects and six seeded papers. Creating a
 * project activates it; `/reader` then lists that project's papers only, names
 * the scope, and offers the two add paths — importing a new file, or filing a
 * seeded paper that is already in the library. The panel reloads itself and the
 * scoped list picks the paper up without a full page reload.
 */

function trackPageErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  return errors;
}

const PROJECT = 'Scope Demo';
const PAPER = 'Attention Is All You Need';
const SEEDED = 6;

test('the reader chooser follows the project scope and adds papers two ways', async ({ page }) => {
  // The config's dev server starts cold and the reader is a lazy chunk.
  test.setTimeout(120_000);
  const errors = trackPageErrors(page);

  await page.goto('/#/reader');
  await expect(page.getByRole('heading', { name: 'Open a paper' })).toBeVisible();
  await expect(page.locator('.reader-select__row')).toHaveCount(SEEDED, { timeout: 60_000 });

  // Creating a project from the library sidebar, as the seed test does, makes it
  // the active project without a page reload (the browser store is in memory).
  await page.getByRole('link', { name: 'Library', exact: true }).click();
  await expect(page.locator('tbody tr.library-row')).toHaveCount(SEEDED, { timeout: 60_000 });
  await page.getByRole('button', { name: 'New project', exact: true }).click();
  const form = page.getByRole('form', { name: 'New project' });
  await form.getByRole('textbox', { name: 'New project' }).fill(PROJECT);
  await form.getByRole('button', { name: 'Create', exact: true }).click();
  const rail = page.getByRole('region', { name: 'Project' });
  await expect(rail.getByRole('button', { name: PROJECT, exact: true })).toHaveAttribute(
    'aria-pressed',
    'true',
  );

  await page.getByRole('link', { name: 'Reader', exact: true }).click();

  const scope = page.getByRole('combobox', { name: 'Project' });
  await expect(scope.locator('option:checked')).toHaveText(PROJECT);
  await expect(page.getByText(`No papers in ${PROJECT} yet.`)).toBeVisible();
  await expect(page.locator('.reader-select__row')).toHaveCount(0);

  // Add from library… lists the seeded papers, none of which are members yet.
  await page.getByRole('button', { name: 'Add from library…' }).click();
  const panel = page.locator('.reader-select__panel');
  await expect(panel).toBeVisible();
  const addButtons = panel.getByRole('button', { name: /^Add / });
  await expect(addButtons).toHaveCount(SEEDED, { timeout: 60_000 });
  await panel.getByRole('button', { name: `Add ${PAPER}` }).click();

  // One Add files the paper: the scoped list has it and the picker drops it.
  await expect(page.locator('.reader-select__row')).toHaveCount(1);
  await expect(page.locator('.reader-select__row')).toContainText(PAPER);
  await expect(panel.getByRole('button', { name: `Add ${PAPER}` })).toHaveCount(0);

  // Switching the scope to All papers restores the seeded list, then back.
  await scope.selectOption({ label: 'All papers' });
  await expect(page.locator('.reader-select__row')).toHaveCount(SEEDED);
  await scope.selectOption({ label: PROJECT });
  await expect(page.locator('.reader-select__row')).toHaveCount(1);

  // Import… opens the shared dialog with the active project preselected.
  await page.getByRole('button', { name: 'Import…' }).click();
  await expect(page.getByRole('heading', { name: 'Import papers' })).toBeVisible();
  await page.getByRole('button', { name: 'Close import dialog' }).click();
  await expect(page.getByRole('heading', { name: 'Import papers' })).toHaveCount(0);

  expect(errors, `pageerror: ${errors.join(' | ')}`).toEqual([]);
});
