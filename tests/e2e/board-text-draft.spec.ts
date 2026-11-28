import { expect, test, type Page } from '@playwright/test';

/**
 * A text card keeps the text typed inside its debounce (TASKS UI-12).
 *
 * The card writes to the board layout after a 500 ms pause, so text typed just
 * before leaving the board used to live only in the timer and was dropped. The
 * card now registers a flush and runs it on unmount, so a navigation inside the
 * debounce window still saves. The browser-mode board store is the in-memory
 * repository, which survives a route change.
 */

const DRAFT = 'Grounding needs a quote, not a paraphrase.';

function trackPageErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  return errors;
}

async function addTextCard(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Add', exact: true }).click();
  const menu = page.getByRole('group', { name: 'Add a card' });
  await expect(menu).toBeVisible();
  await menu.getByRole('button', { name: /^Text/ }).click();
}

test('text typed just before leaving the board survives and reappears', async ({ page }) => {
  // The board route is cold on the first navigation to the dev server.
  test.setTimeout(120_000);

  const errors = trackPageErrors(page);

  await page.goto('/#/board');
  await expect(page.locator('.board-flow')).toBeVisible({ timeout: 30_000 });

  await addTextCard(page);

  const input = page.locator('.board-text__input');
  await expect(input).toBeVisible();
  await expect(input).toHaveValue('');

  // Type, then leave well inside the 500 ms debounce. `fill` and the nav click
  // are two protocol round trips, far under the pause on a local dev server.
  await input.fill(DRAFT);
  await page.getByRole('link', { name: 'Library' }).click();

  await expect(page.locator('h1.page__title')).toHaveText('Library', { timeout: 20_000 });

  await page.getByRole('link', { name: 'Board' }).click();
  await expect(page.locator('.board-flow')).toBeVisible({ timeout: 20_000 });

  const restored = page.locator('.board-text__input');
  await expect(restored).toBeVisible();
  await expect(restored).toHaveValue(DRAFT);

  expect(errors, `pageerror: ${errors.join(' | ')}`).toEqual([]);
});
