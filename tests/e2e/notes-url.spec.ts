import { expect, test } from '@playwright/test';

/**
 * Regression for BL-UI-5: clicking a row used to change only local state, so
 * the opened note was not in the URL and a reload fell back to the newest one.
 * The row now writes `?note=` with a history replace, and that write must not
 * reload the list.
 */
test('choosing a note writes it to the URL without losing the list', async ({ page }) => {
  await page.goto('/#/notes');

  const list = page.getByRole('complementary', { name: 'Note list' });
  await expect(list).toBeVisible({ timeout: 20_000 });

  const rows = list.locator('.note-item');
  await expect(rows.first()).toBeVisible();

  const second = rows.nth(1);
  const id = await second.getAttribute('data-note-id');
  expect(id).not.toBeNull();

  await second.click();

  await expect(page).toHaveURL(new RegExp(`note=${id}`));
  await expect(second).toHaveClass(/note-item--active/);
  await expect(rows.first()).toBeVisible();
});
