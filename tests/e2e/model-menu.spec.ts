import { expect, test, type Page } from '@playwright/test';

/**
 * The top-bar model menu in browser mode (TASKS M2-19).
 *
 * Settings saves a key in the session-only browser fallback, then the spec
 * switches to the library without a reload so that fallback survives (a fresh
 * `page.goto` would reset the module state). The pill opens a listbox of the
 * providers with a stored key plus Mock, a choice saves provider and model in
 * one call, and the trigger keeps the listbox keyboard contract.
 */

/** Collect uncaught page errors; the test asserts the list stayed empty. */
function trackPageErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  return errors;
}

test('the top-bar pill switches models and closes from the keyboard', async ({ page }) => {
  // The config's dev server starts cold and Settings is a lazy chunk.
  test.setTimeout(120_000);
  const errors = trackPageErrors(page);

  await page.goto('/#/settings');
  await expect(page.getByRole('radio', { name: /Anthropic/ })).toBeVisible({ timeout: 60_000 });

  // Save a fake key through the UI; browser mode keeps it for this session.
  await page.getByRole('radio', { name: /Anthropic/ }).click();
  await page.locator('#provider-key').fill('sk-ant-test-0123456789abcdef');
  await page.getByRole('button', { name: 'Save key' }).click();
  await expect(page.getByText('Key saved. It is checked on your first brief.')).toBeVisible();

  // Client-side navigation keeps the in-memory settings and key.
  await page.getByRole('link', { name: 'Library' }).click();
  const pill = page.locator('button.topbar__status');
  const menu = page.getByRole('listbox', { name: 'Models' });
  await expect(pill).toHaveText(/Offline, Mock provider/);

  await pill.click();
  await expect(menu).toBeVisible();
  await expect(menu.getByRole('group', { name: 'Anthropic' })).toContainText('claude-sonnet-4-6');
  await expect(menu.getByRole('group', { name: 'Anthropic' })).toContainText('claude-haiku-4-5');
  await expect(menu.getByRole('group', { name: 'Mock (offline fixtures)' })).toContainText('mock');

  await menu.getByRole('option', { name: /^claude-haiku-4-5/ }).click();
  await expect(menu).toHaveCount(0);
  await expect(pill).toHaveText(/Anthropic, claude-haiku-4-5/);

  await pill.click();
  await expect(menu).toBeVisible();
  await menu.getByRole('option', { name: /^mock/ }).click();
  await expect(pill).toHaveText(/Offline, Mock provider/);

  // ArrowDown opens from the trigger; Escape closes and returns focus.
  await pill.focus();
  await expect(pill).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(menu).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  await expect(pill).toBeFocused();

  expect(errors, `pageerror: ${errors.join(' | ')}`).toEqual([]);
});
