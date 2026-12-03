import { expect, test, type Page } from '@playwright/test';

/**
 * Escape inside the project chip's inline forms.
 *
 * The menu's own Escape handler deliberately ignores keys that come from a
 * form, so before the fix Escape inside New project or Rename did nothing.
 * The forms now cancel themselves without letting the press reach the menu,
 * which must stay open and keep the stored name.
 */

/** Collect uncaught page errors; the test asserts the list stayed empty. */
function trackPageErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  return errors;
}

function chip(page: Page) {
  return page.getByRole('button', { name: /^Project:/ });
}

function menu(page: Page) {
  return page.getByRole('dialog', { name: 'Project menu' });
}

test('Escape cancels the chip forms and leaves the project menu open', async ({ page }) => {
  test.setTimeout(120_000);
  const errors = trackPageErrors(page);

  await page.goto('/#/library');
  await expect(page.locator('tbody tr.library-row').first()).toBeVisible({ timeout: 60_000 });

  // New project: Escape drops the half-typed name and keeps the menu open.
  await chip(page).click();
  await expect(menu(page)).toBeVisible();
  await menu(page).getByRole('button', { name: 'New project…' }).click();
  const newForm = menu(page).getByRole('form', { name: 'New project' });
  const nameField = newForm.getByRole('textbox', { name: 'New project' });
  await expect(nameField).toBeFocused();
  await nameField.fill('Half-typed name');
  await page.keyboard.press('Escape');
  await expect(newForm).toHaveCount(0);
  await expect(menu(page)).toBeVisible();
  await expect(chip(page)).toHaveAttribute('aria-expanded', 'true');
  await expect(menu(page).getByRole('button', { name: 'New project…' })).toBeVisible();

  // Creating a project makes it active, so the menu gains rename controls.
  await menu(page).getByRole('button', { name: 'New project…' }).click();
  const createForm = menu(page).getByRole('form', { name: 'New project' });
  await createForm.getByRole('textbox', { name: 'New project' }).fill('Thesis');
  await createForm.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(menu(page)).toHaveCount(0);
  await expect(chip(page)).toHaveAccessibleName('Project: Thesis');

  // Rename: Escape cancels the edit, keeps the menu and the stored name.
  await chip(page).click();
  await expect(menu(page)).toBeVisible();
  await menu(page).getByRole('button', { name: 'Rename' }).click();
  const renameForm = menu(page).getByRole('form', { name: 'Rename Thesis' });
  const renameField = renameForm.getByRole('textbox', { name: 'Rename project' });
  await expect(renameField).toHaveValue('Thesis');
  await expect(renameField).toBeFocused();
  await renameField.fill('Renamed by accident');
  await page.keyboard.press('Escape');
  await expect(renameForm).toHaveCount(0);
  await expect(menu(page)).toBeVisible();
  await expect(menu(page).getByRole('button', { name: 'Rename' })).toBeVisible();
  await expect(chip(page)).toHaveAccessibleName('Project: Thesis');

  expect(errors, `pageerror: ${errors.join(' | ')}`).toEqual([]);
});
