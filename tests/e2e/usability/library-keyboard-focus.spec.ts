import { expect, test, type Page } from '@playwright/test';

/**
 * BL-UI-9: `j`/`k` move the selection and the DOM focus together.
 *
 * `LibraryPage` keeps the key handler on the scroll region, so the selection
 * could move while the browser's focus stayed on the region. These specs pin the
 * behaviour the row focus depends on: exactly one row in the tab order, focus
 * following the selection, the shortcuts still working with focus on a row, and
 * the focus landing on the selected row after the virtual window remounts it.
 */

/** Rows added above the six seeded papers so the virtual window can remount. */
const EXTRA_ROWS = 16;

function trackErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(`pageerror: ${error.message}`));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(`console.error: ${message.text()}`);
  });
  return errors;
}

/**
 * Adds extra papers to the browser repository, the in-memory store every
 * browser-mode works against. The module is imported from the dev server, so it
 * is the same instance the app already holds (the same seam
 * `tests/e2e/import-dialog.spec.ts` uses to empty the project store).
 */
async function seedExtraRows(page: Page, count: number): Promise<void> {
  await page.evaluate(async (total: number) => {
    const modulePath = '/src/db/memory.ts';
    const memory = (await import(/* @vite-ignore */ modulePath)) as {
      repository: {
        addSource(source: {
          id: string;
          title: string;
          authors: string[];
          year: number | null;
          venue: string;
          status: string;
          tags: string[];
          kind: string;
          addedAt: string;
        }): unknown;
      };
    };

    for (let index = 0; index < total; index += 1) {
      memory.repository.addSource({
        id: `e2e-window-${String(index).padStart(2, '0')}`,
        title: `Window fixture paper ${index + 1}`,
        authors: ['Fixture, Ada'],
        year: 2020,
        venue: 'E2E',
        tags: [],
        kind: 'pdf',
        status: 'queued',
        addedAt: new Date(Date.UTC(2020, 0, index + 1)).toISOString(),
      });
    }
  }, count);
}

/**
 * Re-reads the list the way another import would. The page holds `sources` in
 * state, so a repository write only reaches the table through one of its own
 * refreshes; a bulk status run is the quickest one to trigger without a PDF.
 */
async function refreshList(page: Page): Promise<void> {
  const list = page.locator('.library-table__scroll');
  await list.focus();
  await page.keyboard.press('j');
  await page.keyboard.press('x');

  const bar = page.getByRole('region', { name: 'Bulk actions', exact: true });
  await expect(bar).toBeVisible();
  await bar
    .getByRole('group', { name: 'Set reading status for the selected papers' })
    .getByRole('button', { name: 'Read', exact: true })
    .click();
  await expect(bar.getByRole('status')).toHaveText('Reading status set for 1 paper.');
}

test('j and k move the selection and focus to the row', async ({ page }) => {
  test.setTimeout(90_000);
  const errors = trackErrors(page);

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/');

  const rows = page.locator('tbody tr.library-row');
  await expect(rows).toHaveCount(6);

  // Nothing is selected, so the first row is the list's one tab stop.
  await expect(page.locator('tbody tr.library-row[tabindex="0"]')).toHaveCount(1);
  await expect(rows.first()).toHaveAttribute('tabindex', '0');
  await expect(rows.nth(1)).toHaveAttribute('tabindex', '-1');

  const list = page.locator('.library-table__scroll');
  await list.focus();

  // With nothing selected, `j` starts at the first row.
  await page.keyboard.press('j');
  await expect(rows.first()).toHaveAttribute('aria-current', 'true');
  await expect(rows.first()).toBeFocused();

  await page.keyboard.press('j');
  await expect(rows.nth(1)).toHaveAttribute('aria-current', 'true');
  await expect(rows.nth(1)).toBeFocused();
  await expect(rows.nth(1)).toHaveAttribute('tabindex', '0');
  await expect(rows.first()).toHaveAttribute('tabindex', '-1');

  await page.keyboard.press('j');
  await expect(rows.nth(2)).toBeFocused();
  await expect(rows.nth(2)).toHaveAttribute('aria-current', 'true');

  await page.keyboard.press('k');
  await expect(rows.nth(1)).toBeFocused();
  await expect(rows.nth(1)).toHaveAttribute('aria-current', 'true');

  // The focused row paints its own ring rather than relying on a child control.
  const outline = await rows.nth(1).evaluate((element) => {
    const style = getComputedStyle(element);
    return { line: style.outlineStyle, width: style.outlineWidth };
  });
  expect(outline.line).not.toBe('none');
  expect(outline.width).not.toBe('0px');

  // Enter still opens the paper while the row holds the focus.
  const selectedId = await rows.nth(1).getAttribute('data-row-id');
  expect(selectedId).not.toBeNull();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(new RegExp(`/reader/${selectedId ?? ''}$`));
  await expect(page.locator('.reader')).toBeVisible();

  expect(errors, errors.join('\n')).toEqual([]);
});

test('focus lands on the selected row after the window remounts it', async ({ page }) => {
  test.setTimeout(90_000);
  const errors = trackErrors(page);

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/');

  const rows = page.locator('tbody tr.library-row');
  await expect(rows).toHaveCount(6);
  const firstRowId = await rows.first().getAttribute('data-row-id');
  const secondRowId = await rows.nth(1).getAttribute('data-row-id');
  expect(firstRowId).not.toBeNull();
  expect(secondRowId).not.toBeNull();

  // Enough rows that the mounted slice can move off the selection. The table
  // mounts the visible slice plus overscan, so the count is in the header.
  await seedExtraRows(page, EXTRA_ROWS);
  await refreshList(page);
  await expect(page.locator('.page__sub')).toContainText(`${6 + EXTRA_ROWS} shown`, {
    timeout: 15_000,
  });

  // The page measures the scroll viewport on mount and on resize only.
  await page.setViewportSize({ width: 1440, height: 880 });

  const list = page.locator('.library-table__scroll');
  await list.focus();
  await list.evaluate((element) => {
    element.scrollTop = element.scrollHeight;
  });

  // The top rows have left the mounted window; the scroll region keeps focus.
  await expect(page.locator(`tbody tr.library-row[data-row-id="${firstRowId ?? ''}"]`)).toHaveCount(
    0,
  );
  const lastRowId = await rows.last().getAttribute('data-row-id');
  expect(lastRowId).not.toBeNull();

  // `j` moves one row past the selection (the bulk run above left it on the
  // first row). That row does not exist until the reveal scrolls the window
  // back, so focus has to wait for the remount.
  await page.keyboard.press('j');
  const current = page.locator('tbody tr.library-row[aria-current="true"]');
  await expect(current).toHaveCount(1);
  await expect(current).toBeFocused();
  await expect(current).toHaveAttribute('data-row-id', secondRowId ?? '');
  await expect(page.locator(`tbody tr.library-row[data-row-id="${lastRowId ?? ''}"]`)).toHaveCount(
    0,
  );

  // Focus on the row keeps the shortcuts working; each move keeps them together.
  for (let step = 0; step < 4; step += 1) {
    await page.keyboard.press('j');
    await expect(current).toHaveCount(1);
    await expect(current).toBeFocused();
  }

  expect(errors, errors.join('\n')).toEqual([]);
});
