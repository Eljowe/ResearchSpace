import { expect, test, type Page } from '@playwright/test';

/**
 * Recent searches on the empty Search screen, in browser mode.
 *
 * `tests/unit/search/recentSearches.test.ts` pins the pure list model; this spec
 * drives the rendered page: a query submitted with Enter is listed and replays
 * from its chip, half-typed text is never recorded, the list caps at eight with
 * a repeat moved to the front, and `Clear` removes the region and the stored
 * key. The store is `localStorage[researchSpace.search.recent.v1]`, which this
 * spec also reads directly to prove the page and the store agree.
 */

const RECENT_KEY = 'researchSpace.search.recent.v1';

/** Collect uncaught page errors; the test asserts the list stayed empty. */
function trackPageErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  return errors;
}

/** The page's own field, not the shell's "Search papers, claims and notes" box. */
function searchBox(page: Page) {
  return page.getByRole('textbox', { name: 'Search papers and notes', exact: true });
}

/** Types a query, submits it with Enter, and waits for the results header. */
async function submitSearch(page: Page, query: string): Promise<void> {
  const box = searchBox(page);
  await box.fill(query);
  await box.press('Enter');
  await expect(page).toHaveURL(new RegExp(`q=${query}`));
  await expect(page.locator('.page__title')).toHaveText(`Results for “${query}”`);
}

/** Reads the stored list as parsed JSON, so a malformed value fails loudly. */
async function storedList(page: Page): Promise<unknown> {
  const raw = await page.evaluate((key) => localStorage.getItem(key), RECENT_KEY);
  return raw === null ? null : JSON.parse(raw);
}

test.describe('recent searches', () => {
  test('a submitted search is remembered and replays', async ({ page }) => {
    // The config's dev server starts cold and the Search route is a lazy chunk.
    test.setTimeout(120_000);
    const errors = trackPageErrors(page);

    await page.goto('/#/search');
    await expect(searchBox(page)).toBeVisible({ timeout: 60_000 });

    await submitSearch(page, 'routing');
    await expect(page.getByRole('region', { name: 'Papers' })).toBeVisible();

    // Back to the empty query: the submitted query is listed, the draft is not.
    await page.goto('/#/search');
    const recent = page.getByRole('region', { name: 'Recent searches' });
    await expect(recent).toBeVisible();
    const chip = recent.getByRole('link', { name: 'routing', exact: true });
    await expect(chip).toBeVisible();

    // The chip is a link back to that search, and the results return.
    await chip.click();
    await expect(page).toHaveURL(/q=routing/);
    await expect(page.locator('.page__title')).toHaveText('Results for “routing”');
    await expect(page.getByRole('region', { name: 'Papers' })).toBeVisible();

    await page.evaluate((key) => localStorage.removeItem(key), RECENT_KEY);
    expect(errors, `pageerror: ${errors.join(' | ')}`).toEqual([]);
  });

  test('typing alone does not record', async ({ page }) => {
    test.setTimeout(90_000);
    const errors = trackPageErrors(page);

    await page.goto('/#/search');
    await expect(searchBox(page)).toBeVisible({ timeout: 60_000 });

    await searchBox(page).fill('transform');
    // Past the 200 ms debounce: the URL and the results follow the typing, but
    // nothing is recorded because the form was never submitted.
    await expect(page).toHaveURL(/q=transform/);
    await expect(page.locator('.page__title')).toHaveText('Results for “transform”');
    await page.waitForTimeout(600);

    await page.goto('/#/search');
    await expect(page.locator('.page__title')).toHaveText('Search the workspace');
    await expect(page.getByRole('region', { name: 'Recent searches' })).toHaveCount(0);
    await expect(page.getByRole('region', { name: 'Suggested searches' })).toBeVisible();
    expect(await storedList(page)).toBeNull();

    await page.evaluate((key) => localStorage.removeItem(key), RECENT_KEY);
    expect(errors, `pageerror: ${errors.join(' | ')}`).toEqual([]);
  });

  test('the list caps at eight and a repeat moves to the front', async ({ page }) => {
    test.setTimeout(120_000);
    const errors = trackPageErrors(page);

    await page.goto('/#/search');
    await expect(searchBox(page)).toBeVisible({ timeout: 60_000 });

    const queries = [
      'routing',
      'attention',
      'retrieval',
      'sparse',
      'experts',
      'capacity',
      'router',
      'baseline',
    ];
    for (const query of queries) await submitSearch(page, query);
    // A ninth, already-present query must not grow the list.
    await submitSearch(page, 'retrieval');

    await page.goto('/#/search');
    const recent = page.getByRole('region', { name: 'Recent searches' });
    await expect(recent).toBeVisible();

    const chips = recent.getByRole('link');
    await expect(chips).toHaveCount(8);
    // The repeat is first; the oldest (`routing`) survives at the back.
    await expect(chips.first()).toHaveText('retrieval');
    await expect(chips.last()).toHaveText('routing');
    await expect(chips).toHaveText([
      'retrieval',
      'baseline',
      'router',
      'capacity',
      'experts',
      'sparse',
      'attention',
      'routing',
    ]);

    const stored = await storedList(page);
    expect(Array.isArray(stored)).toBe(true);
    expect(stored as string[]).toHaveLength(8);
    expect(stored as string[]).toEqual(await chips.allTextContents());

    await page.evaluate((key) => localStorage.removeItem(key), RECENT_KEY);
    expect(errors, `pageerror: ${errors.join(' | ')}`).toEqual([]);
  });

  test('Clear empties the list', async ({ page }) => {
    test.setTimeout(90_000);
    const errors = trackPageErrors(page);

    await page.goto('/#/search');
    await expect(searchBox(page)).toBeVisible({ timeout: 60_000 });
    await submitSearch(page, 'routing');

    await page.goto('/#/search');
    await expect(page.getByRole('region', { name: 'Recent searches' })).toBeVisible();
    expect(await storedList(page)).toEqual(['routing']);

    await page.getByRole('button', { name: 'Clear recent searches' }).click();
    await expect(page.getByRole('region', { name: 'Recent searches' })).toHaveCount(0);
    await expect(page.getByRole('region', { name: 'Suggested searches' })).toBeVisible();
    expect(await storedList(page)).toBeNull();

    await page.evaluate((key) => localStorage.removeItem(key), RECENT_KEY);
    expect(errors, `pageerror: ${errors.join(' | ')}`).toEqual([]);
  });
});
