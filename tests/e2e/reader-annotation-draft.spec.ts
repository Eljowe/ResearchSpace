import { expect, test, type Page } from '@playwright/test';

/**
 * Regression for UI-03: a comment typed in the annotation inspector used to be
 * dropped when another annotation was selected, the rail closed, or the app was
 * left, and a pending comment could be written onto the wrong row. The draft is
 * now debounced, flushed on switch/unmount/close, keyed by annotation id, and
 * cancelled by Delete so a deleted annotation is never resurrected.
 */

test.describe.configure({ timeout: 90_000 });

function trackPageErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  return errors;
}

async function openInspector(page: Page) {
  await page.goto('/#/reader/src-001');
  await expect(page.locator('.reader__title')).toHaveText(
    'Sparse Routing in Transformer Language Models: An Empirical Study',
    { timeout: 60_000 },
  );
  const inspector = page.locator('.annotation-inspector');
  await expect(inspector).toBeVisible();
  const rows = inspector.locator('[data-annotation-row]');
  await expect(rows).toHaveCount(2);
  return { inspector, rows };
}

test('a comment typed on one annotation is saved when another is selected', async ({ page }) => {
  const errors = trackPageErrors(page);
  const { rows } = await openInspector(page);

  await rows.nth(0).click();
  const body = page.locator('#annotation-body');
  await expect(body).toBeVisible();
  const original = await body.inputValue();
  await body.fill(`${original}\n\nDraft regression.`);

  // Switch before the 800 ms debounce could fire: only the switch flush saves it.
  await rows.nth(1).click();
  await expect(body).not.toHaveValue(/Draft regression/);

  await rows.nth(0).click();
  await expect(body).toHaveValue(/Draft regression/);

  expect(errors, `pageerror: ${errors.join(' | ')}`).toEqual([]);
});

test('a pending comment is not written back once its annotation is deleted', async ({ page }) => {
  const errors = trackPageErrors(page);
  const { inspector, rows } = await openInspector(page);

  await rows.nth(0).click();
  const body = page.locator('#annotation-body');
  await body.fill('This text must not resurrect the row.');

  // Delete inside the debounce window.
  await inspector.getByRole('button', { name: 'Delete' }).click();
  await expect(rows).toHaveCount(1);

  // Past the debounce: the cancelled timer must not have written anything back.
  await page.waitForTimeout(1200);
  await expect(rows).toHaveCount(1);
  await expect(page.getByText('This text must not resurrect the row.')).toHaveCount(0);

  expect(errors, `pageerror: ${errors.join(' | ')}`).toEqual([]);
});

