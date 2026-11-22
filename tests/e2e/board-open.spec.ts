import { expect, test, type Page } from '@playwright/test';

/**
 * Opening a board card with the keyboard (bug: "Enter does nothing on a board
 * card"). React Flow's drag suppresses the native focus a click would give the
 * inner card, so focus stays on the body and the card's own handler never runs.
 * This drives the real journey: click the seeded paper card once, press Enter,
 * and land on the reader for the same source.
 *
 * The browser-mode board is seeded by the in-memory repository with
 * `board-src-001` for `src-001`, the stub article the Reader renders without a
 * stored PDF.
 */

const SOURCE_ID = 'src-001';
const TITLE = 'Sparse Routing in Transformer Language Models: An Empirical Study';

function trackPageErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  return errors;
}

test('clicking a paper card and pressing Enter opens the reader', async ({ page }) => {
  // The reader route is a lazy chunk (pdf.js); the first navigation can be slow
  // on a cold Vite server.
  test.setTimeout(90_000);

  const errors = trackPageErrors(page);

  await page.goto('/#/board');

  const card = page.locator('.react-flow__node[data-id="board-src-001"]');
  await expect(page.locator('.board-flow')).toBeVisible();
  await expect(card).toBeVisible();

  const cardBody = card.locator('.board-node__card');
  await expect(cardBody).toBeVisible();

  // One click: React Flow's drag would otherwise swallow the focus change.
  await cardBody.click();
  await expect(cardBody).toBeFocused();

  await page.keyboard.press('Enter');

  await expect(page).toHaveURL(new RegExp(`#/reader/${SOURCE_ID}$`), { timeout: 20_000 });
  await expect(page.locator('.reader__title')).toHaveText(TITLE, { timeout: 20_000 });
  // The stub article only renders for the sample source, so this proves the
  // reader document itself came up rather than just the route.
  await expect(page.locator('.reader-doc .doc__title')).toHaveText(TITLE);

  expect(errors, `pageerror: ${errors.join(' | ')}`).toEqual([]);
});
