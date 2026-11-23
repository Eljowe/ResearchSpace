import { expect, test, type Page } from '@playwright/test';

/**
 * The Settings model selector in browser mode.
 *
 * The unit tests in `tests/unit/settings/modelChoice.test.ts` cover the option
 * list and the field state, but they cannot click a provider card or press a
 * key on the rendered `<select>`. This spec drives the real component tree:
 * Mock offers its one fixed id (no custom entry), a hosted provider lists its
 * known ids plus a custom entry with a list price, a custom id survives a click
 * on the already-active provider, switching providers preselects the new
 * default, Local lists the download sizes and RAM hint, and the select stays
 * operable from the keyboard.
 */

/** Collect uncaught page errors; the test asserts the list stayed empty. */
function trackPageErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  return errors;
}

test('provider cards drive the model selector and keep a custom id', async ({ page }) => {
  // The config's dev server starts cold, and the Settings route is a lazy chunk:
  // the first paint can need tens of seconds on a slow machine, so allow the
  // initial load room instead of failing on the default 5 s assertion timeout.
  test.setTimeout(120_000);
  const errors = trackPageErrors(page);

  await page.goto('/#/settings');
  const model = page.locator('#llm-model');
  await expect(model).toBeVisible({ timeout: 60_000 });

  // Mock: one fixed id, so there is nothing to choose and no custom entry.
  await expect(model.locator('option')).toHaveText(['mock']);
  await expect(model).toHaveValue('mock');
  await expect(model.locator('option').filter({ hasText: 'Custom model id…' })).toHaveCount(0);

  // Anthropic: its two known ids, default first, then the custom entry.
  await page.getByRole('radio', { name: /Anthropic/ }).click();
  await expect(model.locator('option')).toHaveText([
    'claude-sonnet-4-6 (default)',
    'claude-haiku-4-5',
    'Custom model id…',
  ]);
  await expect(model).toHaveValue('claude-sonnet-4-6');
  const modelHint = page.locator('.field__hint').filter({ hasText: 'List price:' });
  await expect(modelHint).toBeVisible();

  // Choosing the custom entry reveals the id field prefilled with the current model.
  await model.selectOption({ label: 'Custom model id…' });
  const custom = page.locator('#llm-model-custom');
  await expect(custom).toBeVisible();
  await expect(custom).toHaveValue('claude-sonnet-4-6');
  await custom.fill('claude-sonnet-4-6-preview');
  await expect(custom).toHaveValue('claude-sonnet-4-6-preview');

  // Clicking the already-active provider must not reset the custom id.
  await page.getByRole('radio', { name: /Anthropic/ }).click();
  await expect(custom).toBeVisible();
  await expect(custom).toHaveValue('claude-sonnet-4-6-preview');
  await expect(model).toHaveValue('__custom_model__');

  // OpenAI: its default is preselected and the previous id does not carry over.
  await page.getByRole('radio', { name: /^OpenAI\b/ }).click();
  await expect(custom).toHaveCount(0);
  await expect(model).toHaveValue('gpt-6-luna');

  // Local: known tags with download-size estimates, plus the custom entry.
  await page.getByRole('radio', { name: /^Local/ }).click();
  await expect(model.locator('option')).toHaveText([
    'qwen3:4b — about 2.5 GB',
    'qwen3:8b — about 5.2 GB',
    'gemma3:4b — about 3.3 GB',
    'llama3.2:3b — about 2.0 GB',
    'Custom model id…',
  ]);
  await expect(model).toHaveValue('qwen3:4b');
  await expect(
    page.locator('.field__hint').filter({ hasText: 'A 4B model needs about 4-5 GB of RAM.' }),
  ).toBeVisible();

  // A native select must stay operable from the keyboard.
  await model.focus();
  await expect(model).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(model).toHaveValue('qwen3:8b');

  expect(errors, `pageerror: ${errors.join(' | ')}`).toEqual([]);
});
