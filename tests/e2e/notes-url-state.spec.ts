import { expect, test, type Page } from '@playwright/test';

/**
 * `?note=` follows the note the editor shows.
 *
 * Regression: create, delete and undo changed only local state, so the URL kept
 * naming a note the editor no longer showed (or kept none while one was open).
 * The row click path is covered by `notes-url.spec.ts`; this spec drives the
 * three other ways the selection changes.
 */

/** Collect uncaught page errors; the test asserts the list stayed empty. */
function trackPageErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  return errors;
}

function noteList(page: Page) {
  return page.getByRole('complementary', { name: 'Note list' });
}

function editor(page: Page) {
  return page.getByRole('region', { name: 'Note editor' });
}

/** The `?note=` value in the hash router's URL, or null when absent. */
function noteParam(page: Page): string | null {
  const hash = new URL(page.url()).hash;
  const query = hash.indexOf('?');
  if (query < 0) return null;
  return new URLSearchParams(hash.slice(query + 1)).get('note');
}

function requireId(id: string | null, label: string): string {
  if (id === null) throw new Error(`${label} has no data-note-id`);
  return id;
}

test('creating, deleting and undoing a note keeps ?note= on the note shown', async ({ page }) => {
  test.setTimeout(120_000);
  const errors = trackPageErrors(page);

  await page.goto('/#/notes');
  const list = noteList(page);
  await expect(list).toBeVisible({ timeout: 20_000 });
  const rows = list.locator('.note-item');
  await expect(rows.first()).toBeVisible();
  const seeded = await rows.count();

  // Create: the new note becomes active and the URL names it.
  await list.getByRole('button', { name: 'New', exact: true }).click();
  await expect(rows).toHaveCount(seeded + 1);
  const createdId = requireId(
    await list.locator('.note-item--active').getAttribute('data-note-id'),
    'the created note',
  );
  await expect(page).toHaveURL(new RegExp(`note=${createdId}`));
  await expect(editor(page).getByRole('textbox', { name: 'Note title' })).toBeVisible();

  // Delete: the next note opens, so the URL must name that one, not the gone id.
  await editor(page).getByRole('button', { name: 'Delete this note' }).click();
  await expect(rows).toHaveCount(seeded);
  const nextId = requireId(
    await list.locator('.note-item--active').getAttribute('data-note-id'),
    'the note opened after deleting',
  );
  expect(nextId).not.toBe(createdId);
  await expect(page).toHaveURL(new RegExp(`note=${nextId}`));
  const snackbar = page.locator('.notes__snackbar');
  await expect(snackbar).toBeVisible();
  await expect(snackbar).toContainText('Deleted');

  // Undo: the restored note is active again, and the URL follows it back.
  await snackbar.getByRole('button', { name: 'Undo' }).click();
  await expect(rows).toHaveCount(seeded + 1);
  await expect(list.locator('.note-item--active')).toHaveAttribute('data-note-id', createdId);
  await expect(page).toHaveURL(new RegExp(`note=${createdId}`));

  // Deleting every note must clear the param, never leave an id that is gone.
  const remaining = await rows.count();
  for (let index = 0; index < remaining; index += 1) {
    await rows.first().click();
    await editor(page).getByRole('button', { name: 'Delete this note' }).click();
    await expect(rows).toHaveCount(remaining - index - 1);
  }
  expect(noteParam(page)).toBeNull();
  await expect(page).not.toHaveURL(/note=/);
  await expect(editor(page)).toContainText('No notes yet');

  expect(errors, `pageerror: ${errors.join(' | ')}`).toEqual([]);
});
