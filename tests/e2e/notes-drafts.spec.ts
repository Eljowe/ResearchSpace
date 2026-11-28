import { expect, test, type Page } from '@playwright/test';

/**
 * Regression for UI-02: an edit inside the 800 ms autosave window used to be
 * lost when the window closed. Closing now flushes through one registry, and an
 * unsaved edit is kept in `localStorage` (so it survives a restart) instead of
 * `sessionStorage`.
 *
 * `pagehide` is the browser counterpart of the desktop close request; the
 * registry and its bounded timeout are unit-tested beside the shell.
 */

function trackPageErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  return errors;
}

function noteBody(page: Page) {
  return page.getByRole('region', { name: 'Note editor' }).getByRole('textbox', {
    name: 'Note body, Markdown',
  });
}

test('an edit typed just before the window closes is flushed, not debounced away', async ({
  page,
}) => {
  const errors = trackPageErrors(page);

  await page.goto('/#/notes');
  const editor = page.getByRole('region', { name: 'Note editor' });
  await expect(editor).toBeVisible({ timeout: 20_000 });

  const body = noteBody(page);
  const original = await body.inputValue();
  await body.fill(`${original}\n\nClose flush regression.`);
  const saveState = editor.locator('.notes__save-state');
  await expect(saveState).toHaveText('Unsaved changes');

  // The draft is on this device (localStorage), not in this session only.
  const draftKey = await page.evaluate(
    () =>
      Object.keys(window.localStorage).find((key) => key.startsWith('researchSpace.noteDraft.')) ??
      null,
  );
  expect(draftKey, 'unsaved edit is kept in localStorage').not.toBeNull();

  // Dispatch immediately: the 800 ms debounce has not elapsed yet, so only the
  // close flush can have saved the edit.
  await page.evaluate(() => {
    window.dispatchEvent(new Event('pagehide'));
  });

  await expect(saveState).toHaveText(/^Saved/);
  const draftAfterSave = await page.evaluate(
    () =>
      Object.keys(window.localStorage).find((key) => key.startsWith('researchSpace.noteDraft.')) ??
      null,
  );
  expect(draftAfterSave, 'a saved draft is cleared').toBeNull();

  expect(errors, `pageerror: ${errors.join(' | ')}`).toEqual([]);
});
