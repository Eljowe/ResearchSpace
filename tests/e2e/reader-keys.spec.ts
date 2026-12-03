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

test('j and k walk claims from nothing and typing is not navigation', async ({ page }) => {
  const errors = trackPageErrors(page);

  await openStubReader(page);
  // No claim is active on load: the highlight is on demand (UX section 7).
  await expect(activeClaim(page)).toHaveCount(0);

  await page.keyboard.press('j');
  await expect(activeClaim(page)).toHaveCount(1);
  const afterJ = await activeClaim(page).getAttribute('data-claim-id');

  // `k` from the first claim wraps to the last one, and `j` wraps back.
  await page.keyboard.press('k');
  await expect(activeClaim(page)).not.toHaveAttribute('data-claim-id', afterJ ?? '');
  await page.keyboard.press('j');
  await expect(activeClaim(page)).toHaveAttribute('data-claim-id', afterJ ?? '');

  // In-document find puts the caret in a field: `j` and `k` are typing there,
  // not claim navigation, and the highlight stays on the active claim.
  await page.keyboard.press('Control+f');
  const findInput = page.getByRole('searchbox', { name: 'Find in document' });
  await expect(findInput).toBeFocused();
  await page.keyboard.type('jj');
  await expect(findInput).toHaveValue('jj');
  await page.keyboard.press('j');
  await page.keyboard.press('k');
  await expect(activeClaim(page)).toHaveAttribute('data-claim-id', afterJ ?? '');

  // Escape closes Find first; a second Escape clears the highlight.
  await page.keyboard.press('Escape');
  await expect(findInput).toHaveCount(0);
  await expect(activeClaim(page)).toHaveCount(1);
  await page.keyboard.press('Escape');
  await expect(activeClaim(page)).toHaveCount(0);

  expect(errors, `pageerror: ${errors.join(' | ')}`).toEqual([]);
});

test('a claim highlight appears only when activated and clears again', async ({ page }) => {
  const errors = trackPageErrors(page);

  await openStubReader(page);
  const highlighted = page.locator('.doc__sentence[data-claim-highlight="true"]');
  await expect(highlighted).toHaveCount(0);

  const claim = page.locator('.reader-brief .claim').first();
  await claim.click();
  await expect(claim).toHaveAttribute('aria-pressed', 'true');
  await expect(highlighted).toHaveCount(1);

  // A second click on the active claim toggles the highlight off.
  await claim.click();
  await expect(claim).toHaveAttribute('aria-pressed', 'false');
  await expect(highlighted).toHaveCount(0);

  // Escape clears a live highlight rather than closing the pane.
  await claim.click();
  await expect(highlighted).toHaveCount(1);
  await page.keyboard.press('Escape');
  await expect(highlighted).toHaveCount(0);
  await expect(page.locator('.reader-brief')).toBeVisible();

  expect(errors, `pageerror: ${errors.join(' | ')}`).toEqual([]);
});

test('starting a text selection clears the claim highlight', async ({ page }) => {
  const errors = trackPageErrors(page);

  await openStubReader(page);
  await page.locator('.reader-brief .claim').first().click();
  const highlighted = page.locator('.doc__sentence[data-claim-highlight="true"]');
  await expect(highlighted).toHaveCount(1);

  const sentence = page.locator('.doc__sentence', { hasText: 'Sparse routing has become' });
  await expect(sentence).toBeVisible();
  await sentence.selectText();
  await page.dispatchEvent('.reader-doc__scroll', 'mouseup');

  await expect(page.getByRole('toolbar', { name: 'Selection actions' })).toBeVisible();
  await expect(highlighted).toHaveCount(0);

  expect(errors, `pageerror: ${errors.join(' | ')}`).toEqual([]);
});

test('a picked colour paints on the stub and the claim highlight is gone', async ({ page }) => {
  const errors = trackPageErrors(page);

  await openStubReader(page);
  await page.locator('.reader-brief .claim').first().click();
  const evidence = page.locator('.doc__sentence[data-claim-highlight="true"]');
  await expect(evidence).toHaveCount(1);

  // Selecting other text replaces the evidence highlight (UX section 7).
  const sentence = page.locator('.doc__sentence', { hasText: 'Sparse routing has become' });
  await sentence.selectText();
  await page.dispatchEvent('.reader-doc__scroll', 'mouseup');
  await expect(evidence).toHaveCount(0);

  // Stub annotations are painted as sentence marks, not silently dropped.
  const toolbar = page.getByRole('toolbar', { name: 'Selection actions' });
  await toolbar.getByRole('button', { name: 'Green highlight' }).click();

  const mark = page.locator('.doc__sentence[data-stub-annotation="green"]');
  await expect(mark).toHaveCount(1);
  await expect(mark).toContainText('Sparse routing has become');
  await expect(page.getByRole('toolbar', { name: 'Selection actions' })).toHaveCount(0);
  await expect(page.locator('.doc__sentence[data-claim-highlight="true"]')).toHaveCount(0);

  expect(errors, `pageerror: ${errors.join(' | ')}`).toEqual([]);
});

test('two annotations on one sentence keep both colours', async ({ page }) => {
  const errors = trackPageErrors(page);

  await openStubReader(page);
  const sentence = page.locator('.doc__sentence', { hasText: 'Sparse routing has become' });
  await expect(sentence).toBeVisible();
  const toolbar = page.getByRole('toolbar', { name: 'Selection actions' });

  await sentence.selectText();
  await page.dispatchEvent('.reader-doc__scroll', 'mouseup');
  await expect(toolbar).toBeVisible();
  await toolbar.getByRole('button', { name: 'Yellow highlight' }).click();
  await expect(sentence).toHaveAttribute('data-stub-annotation', /yellow/);

  await sentence.selectText();
  await page.dispatchEvent('.reader-doc__scroll', 'mouseup');
  await expect(toolbar).toBeVisible();
  await toolbar.getByRole('button', { name: 'Green highlight' }).click();

  // Both annotations overlap the same sentence, so both colours are reported
  // rather than the newer mark silently replacing the older one.
  await expect(sentence).toHaveAttribute('data-stub-annotation', /yellow/);
  await expect(sentence).toHaveAttribute('data-stub-annotation', /green/);

  expect(errors, `pageerror: ${errors.join(' | ')}`).toEqual([]);
});
