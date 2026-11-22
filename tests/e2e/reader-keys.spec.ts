import { expect, test, type Page } from '@playwright/test';

// The lazy reader chunk (including pdf.js) is transformed on first navigation;
// allow more than the default 30 s on this machine.
test.describe.configure({ timeout: 90_000 });

/**
 * Reader keyboard map in browser mode (UX 15).
 *
 * The unit suite covers `claimStep` and `shouldIgnoreShortcut`; these specs
 * drive the real keydown handler: the `?` sheet opens, closes and returns
 * focus, `/` reaches the shell's search box through the shared event, and `j`
 * is not read while the composer's textarea has the caret. The sample route
 * keeps the offline stub, so the claims are present without a stored PDF.
 */

const STUB_TITLE = 'Sparse Routing in Transformer Language Models: An Empirical Study';

/** Collect uncaught page errors; each test asserts the list stayed empty. */
function trackPageErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  return errors;
}

async function openStubReader(page: Page): Promise<void> {
  await page.goto('/#/reader/src-001');
  await expect(page.locator('.reader__title')).toHaveText(STUB_TITLE, { timeout: 20_000 });
}

function activeClaim(page: Page) {
  return page.locator('.reader-brief .claim--active');
}

test('the shortcut sheet opens with ? and closes with ? or Escape', async ({ page }) => {
  const errors = trackPageErrors(page);

  await openStubReader(page);
  const claim = page.locator('.reader-brief .claim').nth(1);
  await claim.focus();

  await page.keyboard.press('?');
  const sheet = page.getByRole('dialog', { name: 'Keyboard shortcuts' });
  await expect(sheet).toBeVisible();
  await expect(sheet.getByText('j / k')).toBeVisible();
  await expect(sheet.getByText('Focus the search box')).toBeVisible();

  await page.keyboard.press('?');
  await expect(sheet).toHaveCount(0);
  await expect(claim).toBeFocused();

  await page.keyboard.press('?');
  await expect(sheet).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(sheet).toHaveCount(0);
  await expect(claim).toBeFocused();

  expect(errors, `pageerror: ${errors.join(' | ')}`).toEqual([]);
});

test('/ focuses the shell search box', async ({ page }) => {
  const errors = trackPageErrors(page);

  await openStubReader(page);
  const search = page.getByRole('searchbox', { name: 'Search papers, claims and notes' });
  await expect(search).not.toBeFocused();

  await page.keyboard.press('/');
  await expect(search).toBeFocused();

  expect(errors, `pageerror: ${errors.join(' | ')}`).toEqual([]);
});

test('j and k walk claims but are ignored while typing in the notes composer', async ({ page }) => {
  const errors = trackPageErrors(page);

  await openStubReader(page);
  const before = await activeClaim(page).getAttribute('data-claim-id');

  await page.keyboard.press('j');
  await expect(activeClaim(page)).not.toHaveAttribute('data-claim-id', before ?? '');
  const afterJ = await activeClaim(page).getAttribute('data-claim-id');

  // `n` opens the margin and puts the caret in the composer title.
  await page.keyboard.press('n');
  const panel = page.locator('#reader-notes');
  await expect(panel).toBeVisible();
  const title = panel.getByRole('textbox', { name: 'Note title' });
  await expect(title).toBeFocused();

  // Typing `j` in the title and body fields is typing, not navigation.
  await page.keyboard.type('jj');
  await expect(title).toHaveValue('jj');
  const body = panel.getByRole('textbox', { name: 'Note body, Markdown' });
  await body.click();
  await page.keyboard.press('j');
  await page.keyboard.press('k');
  await expect(activeClaim(page)).toHaveAttribute('data-claim-id', afterJ ?? '');

  expect(errors, `pageerror: ${errors.join(' | ')}`).toEqual([]);
});
