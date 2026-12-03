import { expect, test, type Locator, type Page } from '@playwright/test';

/**
 * The library inspector's reach and its keyboard contract.
 *
 * Below 1800px the inspector is a panel under a tall table, so `Edit` used to
 * select a paper the user could not see. `Edit` now scrolls the panel into view
 * and focuses it, while j/k only moves the selection; `Escape`, the panel's ✕
 * and a second `Edit` all close it; an unsaved edit survives a deselection.
 * One row is in the tab order and only its controls are tabbable, and `Enter`
 * on a row control belongs to that control rather than opening the reader.
 */

const ROW = 'tbody tr.library-row';
const INSPECTOR = '.library-inspector';

function trackPageErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  return errors;
}

async function openLibrary(page: Page): Promise<void> {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/#/library');
  await expect(page.locator(ROW).first()).toBeVisible({ timeout: 60_000 });
}

function editButton(row: Locator): Locator {
  return row.getByRole('button', { name: 'Edit metadata' });
}

/** The inspector's empty state names itself; a selected paper shows its form. */
function selectedTitle(page: Page): Locator {
  return page.locator(`${INSPECTOR} .library-inspector__title`);
}

/** Count of controls in a row that are in the tab order. */
async function rowTabStops(page: Page): Promise<number[]> {
  return page
    .locator(ROW)
    .evaluateAll((rows) => rows.map((row) => row.querySelectorAll('[tabindex="0"]').length));
}

test('Edit reveals and toggles the inspector, and Escape clears it', async ({ page }) => {
  test.setTimeout(120_000);
  const errors = trackPageErrors(page);
  await openLibrary(page);

  const rows = page.locator(ROW);
  const first = rows.nth(0);
  const second = rows.nth(1);
  const secondTitle = (await second.locator('.source-title').innerText()).trim();

  // Reveal: the panel below the table is scrolled to and focused.
  await editButton(second).click();
  await expect(selectedTitle(page)).toHaveText(secondTitle);
  await expect(page.locator(INSPECTOR)).toBeInViewport();
  await expect
    .poll(() =>
      page.evaluate(() => document.activeElement?.classList.contains('library-inspector')),
    )
    .toBe(true);

  // j/k only moves the selection: the page must not jump to the panel.
  await second.focus();
  const scrollBefore = await page.evaluate(() => window.scrollY);
  await page.keyboard.press('k');
  await expect(selectedTitle(page)).toHaveText(
    (await first.locator('.source-title').innerText()).trim(),
  );
  expect(await page.evaluate(() => window.scrollY)).toBe(scrollBefore);

  // Escape on the panel closes it and hands the focus to the list.
  await page.locator(INSPECTOR).focus();
  await page.keyboard.press('Escape');
  await expect(page.locator(`${INSPECTOR} .library-inspector__title`)).toHaveCount(0);
  await expect
    .poll(() => page.evaluate(() => document.activeElement?.matches('tbody tr.library-row')))
    .toBe(true);
  await expect(rows.nth(0)).toHaveAttribute('tabindex', '0');

  // Escape inside a field keeps the panel open: the field owns the key.
  await editButton(rows.nth(0)).click();
  await page.locator(`${INSPECTOR} .metadata-form`).getByLabel('Title', { exact: true }).focus();
  await page.keyboard.press('Escape');
  await expect(selectedTitle(page)).toBeVisible();

  // The ✕ closes the panel as well, and the toggle opens then closes it.
  await page.getByRole('button', { name: 'Close the inspector' }).click();
  await expect(page.locator(`${INSPECTOR} .library-inspector__title`)).toHaveCount(0);
  await editButton(rows.nth(0)).click();
  await expect(selectedTitle(page)).toBeVisible();
  await editButton(rows.nth(0)).click();
  await expect(page.locator(`${INSPECTOR} .library-inspector__title`)).toHaveCount(0);

  // A dialog owns Escape while it is open: the selection survives it.
  await editButton(rows.nth(0)).click();
  await page.getByRole('button', { name: 'Export', exact: true }).click();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(selectedTitle(page)).toBeVisible();

  expect(errors, `pageerror: ${errors.join(' | ')}`).toEqual([]);
});

test('a draft survives a deselection and one row is one tab stop', async ({ page }) => {
  test.setTimeout(120_000);
  const errors = trackPageErrors(page);
  await openLibrary(page);

  const rows = page.locator(ROW);
  const firstTitle = (await rows.nth(0).locator('.source-title').innerText()).trim();
  const secondTitle = (await rows.nth(1).locator('.source-title').innerText()).trim();

  // One row holds the tab stop: four controls in it, none in the others.
  const stops = await rowTabStops(page);
  expect(stops.filter((count) => count > 0)).toHaveLength(1);
  expect(stops.reduce((total, count) => total + count, 0)).toBe(4);

  // Typing into the metadata form and selecting another paper keeps the text.
  const DRAFTED = 'A title the user was still editing';
  await editButton(rows.nth(0)).click();
  const form = page.locator(`${INSPECTOR} .metadata-form`);
  const titleField = form.getByLabel('Title', { exact: true });
  await expect(titleField).toHaveValue(firstTitle.length > 0 ? firstTitle : '');
  await titleField.fill(DRAFTED);

  const tagInput = page.locator(`${INSPECTOR}`).getByLabel('Add tag', { exact: true });
  await tagInput.fill('half-typed');

  await rows.nth(1).locator('td.library-table__cell--authors').click();
  await expect(selectedTitle(page)).toHaveText(secondTitle);
  await expect(
    page.locator(`${INSPECTOR} .metadata-form`).getByLabel('Title', { exact: true }),
  ).not.toHaveValue(DRAFTED);

  await editButton(rows.nth(0)).click();
  await expect(selectedTitle(page)).toHaveText(firstTitle);
  await expect(
    page.locator(`${INSPECTOR} .metadata-form`).getByLabel('Title', { exact: true }),
  ).toHaveValue(DRAFTED);
  await expect(page.locator(`${INSPECTOR}`).getByLabel('Add tag', { exact: true })).toHaveValue(
    'half-typed',
  );

  // Enter on a row control belongs to the control: Edit does not open the reader.
  await editButton(rows.nth(0)).focus();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/#\/library/);
  await expect(page.locator(`${INSPECTOR} .library-inspector__title`)).toHaveCount(0);

  // Enter on the row itself opens the reader, as before.
  await rows.nth(0).focus();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/#\/reader\//);

  expect(errors, `pageerror: ${errors.join(' | ')}`).toEqual([]);
});
