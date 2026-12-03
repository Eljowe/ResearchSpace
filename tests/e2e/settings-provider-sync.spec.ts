import { expect, test, type Page } from '@playwright/test';

/**
 * Providers and the top-bar model menu share one settings store.
 *
 * The Settings screen stays mounted while the model menu saves a new pair. A
 * clean form adopts the write; a dirty form keeps its edits and offers the new
 * settings instead. `Test connection` resolves the saved pair, so it is
 * disabled while the form shows a different provider, model or base URL — but
 * a budget edit alone does not make it stale.
 */

/** Collect uncaught page errors; the test asserts the list stayed empty. */
function trackPageErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  return errors;
}

function testConnection(page: Page) {
  return page.getByRole('button', { name: 'Test connection' });
}

function useNewSettings(page: Page) {
  return page.getByRole('button', { name: 'Use new settings' });
}

/** Opens Settings, selects Anthropic and saves it as the stored baseline. */
async function saveAnthropic(page: Page): Promise<void> {
  await page.goto('/#/settings');
  await expect(page.locator('#llm-model')).toBeVisible({ timeout: 60_000 });
  await page.getByRole('radio', { name: /Anthropic/ }).click();
  await expect(page.locator('#llm-model')).toHaveValue('claude-sonnet-4-6');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByText('Saved', { exact: true })).toBeVisible();
}

/** Switches to Mock through the top bar, as a second screen would. */
async function switchModelExternally(page: Page): Promise<void> {
  await page.getByRole('button', { name: /^Model:/ }).click();
  const menu = page.getByRole('dialog', { name: 'Model menu' });
  await expect(menu).toBeVisible();
  await menu.getByRole('option', { name: /mock/i }).click();
  await expect(menu).toHaveCount(0);
}

test('a clean Providers form adopts a model switch made elsewhere', async ({ page }) => {
  test.setTimeout(120_000);
  const errors = trackPageErrors(page);
  await saveAnthropic(page);

  await expect(page.getByRole('radio', { name: /Anthropic/ })).toHaveAttribute(
    'aria-checked',
    'true',
  );
  await expect(testConnection(page)).toBeEnabled();

  await switchModelExternally(page);

  // Clean form: the write is adopted and nothing is offered to the user.
  await expect(page.getByRole('radio', { name: /^Mock/ })).toHaveAttribute('aria-checked', 'true');
  await expect(page.locator('#llm-model')).toHaveValue('mock');
  await expect(useNewSettings(page)).toHaveCount(0);
  await expect(testConnection(page)).toBeEnabled();

  expect(errors, `pageerror: ${errors.join(' | ')}`).toEqual([]);
});

test('a dirty Providers form keeps its edits and offers the new settings', async ({ page }) => {
  test.setTimeout(120_000);
  const errors = trackPageErrors(page);
  await saveAnthropic(page);

  // A budget edit is dirty but does not change the pair the test resolves.
  const budget = page.locator('#llm-budget');
  await expect(budget).toHaveValue('0');
  await budget.fill('25');
  await expect(testConnection(page)).toBeEnabled();

  // A model edit does: the button must be disabled with its reason.
  await page.locator('#llm-model').selectOption({ label: 'Custom model id…' });
  const custom = page.locator('#llm-model-custom');
  await custom.fill('claude-sonnet-4-6-preview');
  await expect(custom).toHaveValue('claude-sonnet-4-6-preview');
  await expect(testConnection(page)).toBeDisabled();
  await expect(
    page.getByText('Save to test: the form differs from the saved provider, model, or base URL.'),
  ).toBeVisible();

  // The top bar writes a new pair while this form is dirty.
  await switchModelExternally(page);

  const notice = page.getByRole('status').filter({ hasText: 'changed elsewhere' });
  await expect(notice).toBeVisible();
  await expect(notice).toContainText('The model was changed elsewhere to mock, mock.');
  // The edits are kept, not silently overwritten.
  await expect(page.getByRole('radio', { name: /Anthropic/ })).toHaveAttribute(
    'aria-checked',
    'true',
  );
  await expect(custom).toHaveValue('claude-sonnet-4-6-preview');
  await expect(budget).toHaveValue('25');
  await expect(testConnection(page)).toBeDisabled();

  // Accepting the new settings replaces the form and clears the notice.
  await useNewSettings(page).click();
  await expect(page.getByRole('radio', { name: /^Mock/ })).toHaveAttribute('aria-checked', 'true');
  await expect(page.locator('#llm-model')).toHaveValue('mock');
  await expect(custom).toHaveCount(0);
  await expect(useNewSettings(page)).toHaveCount(0);
  await expect(testConnection(page)).toBeEnabled();

  expect(errors, `pageerror: ${errors.join(' | ')}`).toEqual([]);
});
