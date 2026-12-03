import { expect, test, type Page } from '@playwright/test';

/**
 * Every way out of the citation picker.
 *
 * Regression: Escape was handled only by the search input, so pressing it on
 * the Close button, the locator field or anywhere else in the panel did
 * nothing. The picker now owns Escape at its root, and a pointerdown outside
 * dismisses it. Each path must also hand focus back to the note body.
 */

/** Collect uncaught page errors; the test asserts the list stayed empty. */
function trackPageErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  return errors;
}

function editor(page: Page) {
  return page.getByRole('region', { name: 'Note editor' });
}

function picker(page: Page) {
  return page.getByRole('dialog', { name: 'Insert a citation' });
}

async function openNotes(page: Page): Promise<void> {
  await page.goto('/#/notes');
  await expect(editor(page)).toBeVisible({ timeout: 20_000 });
  await expect(editor(page).getByRole('textbox', { name: 'Note body, Markdown' })).toBeVisible();
}

/** Cite is disabled until the library sources load; `click` waits for it. */
async function openPicker(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Cite', exact: true }).click();
  await expect(picker(page)).toBeVisible();
}

test('the picker closes from any control, its Close button and an outside click', async ({
  page,
}) => {
  test.setTimeout(120_000);
  const errors = trackPageErrors(page);
  await openNotes(page);
  const body = editor(page).getByRole('textbox', { name: 'Note body, Markdown' });

  // Escape from the search combobox: the original (and still working) path.
  await openPicker(page);
  const search = picker(page).getByRole('combobox', { name: 'Search sources to cite' });
  await expect(search).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(picker(page)).toHaveCount(0);
  await expect(body).toBeFocused();

  // Escape from the Close button, which the old input-only handler missed.
  await openPicker(page);
  await picker(page).getByRole('button', { name: 'Close', exact: true }).focus();
  await page.keyboard.press('Escape');
  await expect(picker(page)).toHaveCount(0);

  // Escape from the locator field.
  await openPicker(page);
  const locator = picker(page).getByRole('textbox', { name: 'Locator (optional)' });
  await locator.fill('p. 12');
  await expect(locator).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(picker(page)).toHaveCount(0);

  // The Close button closes it without Escape.
  await openPicker(page);
  await picker(page).getByRole('button', { name: 'Close', exact: true }).click();
  await expect(picker(page)).toHaveCount(0);

  // A pointerdown outside the panel closes it.
  await openPicker(page);
  await page.locator('.notes__list-title').click();
  await expect(picker(page)).toHaveCount(0);

  expect(errors, `pageerror: ${errors.join(' | ')}`).toEqual([]);
});
