import { expect, test, type Page } from '@playwright/test';

/**
 * Startup splash handover (bug: "sometimes the window opens empty").
 *
 * The main window starts hidden behind the inline `#boot-splash`. It is dropped
 * only when the shell reports its first route painted (`data-app-ready`), so the
 * splash window at `#/splash` must keep it because that window never sets the
 * flag. Both halves run in browser mode, where the handover is all CSS.
 */

const APP_NAME = 'researchSpace';

function trackPageErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  return errors;
}

test('the main window keeps the splash until the route has painted', async ({ page }) => {
  const errors = trackPageErrors(page);

  await page.goto('/#/library');

  await expect(page.locator('#boot-splash')).toBeHidden();
  await expect(page.locator('html')).toHaveAttribute('data-app-ready', 'true');

  // The lazy route chunk is the point: `.content` holds the library page, not
  // the router's loading placeholder.
  const content = page.locator('.content');
  await expect(content).toBeVisible();
  await expect(content).not.toBeEmpty();
  await expect(content.locator('.page .page__title')).toHaveText('Sources');

  expect(errors, `pageerror: ${errors.join(' | ')}`).toEqual([]);
});

test('the splash window keeps the splash up and never reports readiness', async ({ page }) => {
  await page.goto('/#/splash');

  const splash = page.locator('#boot-splash');
  await expect(splash).toBeVisible();
  await expect(splash.locator('.boot-splash__name')).toHaveText(APP_NAME);

  // SplashPage has mounted and paced its status to "Ready"; the window still
  // shows the splash because only the main shell announces readiness.
  await expect(page.locator('#boot-splash-status')).toHaveText('Ready', { timeout: 10_000 });
  await expect(splash).toBeVisible();
  await expect(page.locator('html')).not.toHaveAttribute('data-app-ready', 'true');
});
