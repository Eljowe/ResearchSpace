import { expect, test, type Page } from '@playwright/test';

// The lazy reader chunk is transformed on first navigation; allow more than the
// default 30 s on this machine, like the other reader specs.
test.describe.configure({ timeout: 90_000 });

/**
 * In-document find on the offline stub (UX 15).
 *
 * The sample route renders the stub article, so the match count is the real
 * number of `routing` occurrences in its text (7). The spec drives the real
 * keyboard map: Ctrl+F opens and focuses the searchbox, Enter/Shift+Enter cycle
 * the current match, and Escape closes, clears the marks and returns focus to
 * the document.
 */

const STUB_TITLE = 'Sparse Routing in Transformer Language Models: An Empirical Study';

/** Collect uncaught page errors; the test asserts the list stayed empty. */
function trackPageErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  return errors;
}

async function openStubReader(page: Page): Promise<void> {
  await page.goto('/#/reader/src-001');
  await expect(page.locator('.reader__title')).toHaveText(STUB_TITLE, { timeout: 20_000 });
}

test('Ctrl+F opens find, Enter cycles the current match, Escape clears it', async ({ page }) => {
  const errors = trackPageErrors(page);

  await openStubReader(page);
  await page.keyboard.press('Control+f');

  const search = page.getByRole('searchbox', { name: 'Find in document' });
  await expect(search).toBeVisible();
  await expect(search).toBeFocused();

  await search.fill('routing');

  const count = page.locator('.pdf-find__count');
  const current = page.locator('.doc__sentence--find-current');
  await expect(count).toHaveText('1 of 7');
  await expect(page.locator('.doc__sentence--find')).toHaveCount(7);
  await expect(current).toHaveCount(1);
  await expect(current).toContainText('Sparse routing');

  // Enter moves to the next match and the current mark follows it.
  await page.keyboard.press('Enter');
  await expect(count).toHaveText('2 of 7');
  await expect(current).toHaveCount(1);
  await expect(current).toContainText('routing decisions');

  // Shift+Enter moves back.
  await page.keyboard.press('Shift+Enter');
  await expect(count).toHaveText('1 of 7');
  await expect(current).toContainText('Sparse routing');

  // Escape closes the bar, clears every mark and refocuses the document.
  await page.keyboard.press('Escape');
  await expect(search).toHaveCount(0);
  await expect(page.locator('.doc__sentence--find')).toHaveCount(0);
  await expect(page.locator('.doc__sentence--find-current')).toHaveCount(0);
  await expect(page.locator('.reader-doc__scroll')).toBeFocused();

  expect(errors, `pageerror: ${errors.join(' | ')}`).toEqual([]);
});
