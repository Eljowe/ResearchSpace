import { expect, test, type Page } from '@playwright/test';

/**
 * Browser-mode smoke e2e for the three screens that seed themselves (TASKS
 * M2-12). This runs against `npm run dev`, where the Tauri IPC is mocked, so
 * every screen is driven by the in-memory repository from `src/db/seed.ts`.
 *
 * The real-PDF brief states (empty with a disabled reason, generating, ready,
 * failed) cannot be reached here: opening a PDF needs a native file dialog or a
 * File that only the component tree can construct. Those states stay covered by
 * the vitest brief pipeline test (`tests/unit/brief/persistence.test.ts` and the
 * generate pipeline), which drives real bytes through `extractPaper` +
 * `generateGroundedBrief` without a browser.
 */

/** Collect uncaught page errors; each test asserts the list stayed empty. */
function trackPageErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  return errors;
}

test('reader shows the empty-brief state and the stub claim demo', async ({ page }) => {
  const errors = trackPageErrors(page);

  await page.goto('/#/reader/src-001');

  await expect(page.getByRole('heading', { name: 'No brief for this demo' })).toBeVisible();

  const generate = page.getByRole('button', { name: 'Generate brief' });
  await expect(generate).toBeDisabled();
  await expect(
    page.getByText('Open a PDF to generate a grounded brief from its sections.'),
  ).toBeVisible();

  // The stub brief is the offline demo: claims with verbatim quotes.
  await expect(page.locator('.reader-brief .claim').first()).toBeVisible();
  await expect(page.locator('.reader-brief .claim').first()).toContainText('[');

  expect(errors, `pageerror: ${errors.join(' | ')}`).toEqual([]);
});

test('notes shows the list and a mounted editor', async ({ page }) => {
  const errors = trackPageErrors(page);

  await page.goto('/#/notes');

  await expect(page.getByRole('region', { name: 'Note editor' })).toBeVisible();
  await expect(page.locator('.note-item').first()).toBeVisible();
  await expect(page.locator('.notes__title-input')).toBeVisible();

  expect(errors, `pageerror: ${errors.join(' | ')}`).toEqual([]);
});

test('board mounts the canvas with the seeded nodes', async ({ page }) => {
  const errors = trackPageErrors(page);

  await page.goto('/#/board');

  await expect(page.locator('.board-flow')).toBeVisible();
  await expect(page.locator('.react-flow__node').first()).toBeVisible();

  expect(errors, `pageerror: ${errors.join(' | ')}`).toEqual([]);
});
