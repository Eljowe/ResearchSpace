import { expect, test, type Page } from '@playwright/test';

/**
 * The Settings tab strip in browser mode.
 *
 * `tests/unit/settings/settingsTabs.test.ts` pins the pure model; this spec
 * drives the rendered page: four tabs, the URL and storage following a click,
 * the arrow/Home/End keyboard path, a deep link that survives a later plain
 * visit, and unsaved Provider edits surviving a tab round trip. About's browser
 * answer comes from the IPC registry's `app_info` fixture, so the version row is
 * asserted with its mock value rather than skipped.
 */

/** Collect uncaught page errors; the test asserts the list stayed empty. */
function trackPageErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  return errors;
}

test('the tab strip switches panels and follows the keyboard', async ({ page }) => {
  // The config's dev server starts cold and the Settings route is a lazy chunk.
  test.setTimeout(120_000);
  const errors = trackPageErrors(page);

  await page.goto('/#/settings');

  // Providers is the default: its model selector is the first paint marker.
  await expect(page.locator('#llm-model')).toBeVisible({ timeout: 60_000 });
  const strip = page.getByRole('tablist', { name: 'Settings sections' });
  const tabs = strip.getByRole('tab');
  await expect(tabs).toHaveCount(4);
  await expect(tabs).toHaveText(['Providers', 'Storage', 'Privacy', 'About']);
  await expect(tabs.first()).toHaveAttribute('aria-selected', 'true');

  // The URL and storage follow the click; only the selected panel is shown
  // (visited panels stay mounted, hidden).
  await strip.getByRole('tab', { name: 'Storage' }).click();
  const panels = page.getByRole('tabpanel');
  await expect(panels).toHaveCount(1);
  await expect(panels).toHaveAccessibleName('Storage');
  await expect(page.getByRole('heading', { level: 2, name: 'Storage and backups' })).toBeVisible();
  await expect(page).toHaveURL(/#\/settings\?tab=storage$/);
  await expect(strip.getByRole('tab', { name: 'Storage' })).toHaveAttribute(
    'aria-selected',
    'true',
  );
  const stored = await page.evaluate(() => localStorage.getItem('researchSpace.settings.tab.v1'));
  expect(stored).toBe('storage');

  await strip.getByRole('tab', { name: 'Privacy' }).click();
  await expect(panels).toHaveCount(1);
  await expect(panels).toHaveAccessibleName('Privacy');
  await expect(page.getByRole('heading', { level: 2, name: 'Privacy' })).toBeVisible();

  await strip.getByRole('tab', { name: 'About' }).click();
  await expect(panels).toHaveCount(1);
  await expect(panels).toHaveAccessibleName('About');
  await expect(page.getByRole('heading', { level: 2, name: 'About' })).toBeVisible();
  await expect(panels).toContainText('0.1.0-mock');

  // Keyboard: ArrowRight moves selection and focus, Home and End jump to the
  // ends. Clicking Providers keeps the strip's roving tabindex model intact.
  const providersTab = strip.getByRole('tab', { name: 'Providers' });
  await providersTab.click();
  await expect(page).toHaveURL(/#\/settings$/);
  await providersTab.focus();
  await expect(providersTab).toBeFocused();

  await page.keyboard.press('ArrowRight');
  const storageTab = strip.getByRole('tab', { name: 'Storage' });
  await expect(storageTab).toBeFocused();
  await expect(storageTab).toHaveAttribute('aria-selected', 'true');
  await expect(panels).toHaveAccessibleName('Storage');

  await page.keyboard.press('Home');
  await expect(providersTab).toBeFocused();
  await expect(providersTab).toHaveAttribute('aria-selected', 'true');

  await page.keyboard.press('End');
  await expect(strip.getByRole('tab', { name: 'About' })).toBeFocused();
  await expect(strip.getByRole('tab', { name: 'About' })).toHaveAttribute('aria-selected', 'true');

  expect(errors, `pageerror: ${errors.join(' | ')}`).toEqual([]);
});

test('a deep link opens its tab and a plain visit keeps it', async ({ page }) => {
  test.setTimeout(120_000);
  const errors = trackPageErrors(page);

  await page.goto('/#/settings?tab=about');
  const aboutTab = page.getByRole('tab', { name: 'About' });
  await expect(aboutTab).toHaveAttribute('aria-selected', 'true', { timeout: 60_000 });

  const aboutPanel = page.getByRole('tabpanel');
  await expect(page.getByRole('tabpanel')).toHaveCount(1);
  await expect(aboutPanel).toHaveAccessibleName('About');

  // About reads `app_info`; in browser mode that is the registry fixture.
  await expect(aboutPanel.getByText('0.1.0-mock')).toBeVisible();
  await expect(aboutPanel).toContainText('browser');
  await expect(aboutPanel).toContainText('memory://researchspace');
  await expect(aboutPanel).toContainText('Tauri 2, React 19, SQLite (bundled, FTS5) and pdf.js.');

  // The deep link is remembered, so a plain visit in this page instance keeps
  // About and a reload still opens it from storage.
  await page.goto('/#/settings');
  await expect(page.getByRole('tabpanel')).toHaveAccessibleName('About');
  await page.reload();
  await expect(aboutTab).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByRole('tabpanel')).toHaveAccessibleName('About');

  await page.evaluate(() => localStorage.removeItem('researchSpace.settings.tab.v1'));

  expect(errors, `pageerror: ${errors.join(' | ')}`).toEqual([]);
});

test('unsaved Provider edits survive a tab round trip', async ({ page }) => {
  test.setTimeout(120_000);
  const errors = trackPageErrors(page);

  await page.goto('/#/settings');
  await expect(page.locator('#llm-model')).toBeVisible({ timeout: 60_000 });

  // A provider, a custom model id and a typed (unsaved) API key.
  await page.getByRole('radio', { name: /Anthropic/ }).click();
  await page.locator('#llm-model').selectOption({ label: 'Custom model id…' });
  const custom = page.locator('#llm-model-custom');
  await custom.fill('claude-sonnet-4-6-preview');
  await page.locator('#provider-key').fill('sk-ant-draft-key');

  // Visit the other panels and come back.
  const strip = page.getByRole('tablist', { name: 'Settings sections' });
  await strip.getByRole('tab', { name: 'Storage' }).click();
  await expect(page.getByRole('heading', { level: 2, name: 'Storage and backups' })).toBeVisible();
  await strip.getByRole('tab', { name: 'Privacy' }).click();
  await expect(page.getByRole('heading', { level: 2, name: 'Privacy' })).toBeVisible();
  await strip.getByRole('tab', { name: 'Providers' }).click();

  // Every visited panel is still mounted; the two inactive ones are hidden.
  await expect(page.locator('[role="tabpanel"]')).toHaveCount(3);
  await expect(page.locator('[role="tabpanel"][hidden]')).toHaveCount(2);
  await expect(custom).toBeVisible();
  await expect(custom).toHaveValue('claude-sonnet-4-6-preview');
  await expect(page.locator('#llm-model')).toHaveValue('__custom_model__');
  await expect(page.locator('#provider-key')).toHaveValue('sk-ant-draft-key');
  await expect(page.getByRole('radio', { name: /Anthropic/ })).toHaveAttribute(
    'aria-checked',
    'true',
  );

  // The key was never written to web storage.
  const stored = await page.evaluate(() =>
    JSON.stringify({ ...localStorage, ...sessionStorage }),
  );
  expect(stored).not.toContain('sk-ant-draft-key');

  expect(errors, `pageerror: ${errors.join(' | ')}`).toEqual([]);
});
