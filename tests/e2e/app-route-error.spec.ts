import { expect, test, type Page } from '@playwright/test';

/**
 * Regression for the missing route error boundary: a render throw (or a failed
 * lazy chunk, which throws in the same place) used to unmount the whole shell
 * and leave a blank window with no way back.
 *
 * The probe route exists only in a development build, which is what the e2e
 * suite runs; a production build has no such route.
 */

/** Collect uncaught page errors. A caught render error is not one of these. */
function trackPageErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  return errors;
}

test('a failing route keeps the shell mounted and offers a way back', async ({ page }) => {
  const errors = trackPageErrors(page);

  await page.goto('/#/');
  await expect(page.locator('h1.page__title')).toHaveText('Library', { timeout: 20_000 });

  await page.goto('/#/__route-error');

  const alert = page.getByRole('alert');
  await expect(alert).toBeVisible();
  const heading = page.getByRole('heading', { name: 'This screen could not be shown' });
  await expect(heading).toBeVisible();
  // Focus lands on the failure message, so the error is not silent for a
  // screen-reader user, and the buttons are the next tab stops.
  await expect(heading).toBeFocused();

  // The shell around the failed route is still there, which is the whole point:
  // the rail, the top-bar search and the project chip never unmounted.
  await expect(page.locator('.rail__nav')).toBeVisible();
  await expect(
    page.getByRole('searchbox', { name: 'Search papers, claims and notes' }),
  ).toBeVisible();
  await expect(page.getByRole('link', { name: 'Library', exact: true })).toBeVisible();

  // "Go to Library" resets the boundary and lands on a working screen.
  await page.getByRole('link', { name: 'Go to Library' }).click();
  await expect(page.locator('h1.page__title')).toHaveText('Library');
  await expect(page.getByRole('alert')).toHaveCount(0);

  // A fresh navigation to the failing route fails again instead of sticking in
  // the old failed state, and the rail still works from there.
  await page.evaluate(() => {
    window.location.hash = '#/__route-error';
  });
  await expect(page.getByRole('heading', { name: 'This screen could not be shown' })).toBeVisible();
  await expect(page.locator('.rail__nav')).toBeVisible();

  await page.getByRole('link', { name: 'Board', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'This screen could not be shown' })).toHaveCount(
    0,
  );
  await expect(page).toHaveURL(/#\/board$/);

  expect(errors, `pageerror: ${errors.join(' | ')}`).toEqual([]);
});
