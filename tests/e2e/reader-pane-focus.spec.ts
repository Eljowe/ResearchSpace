import { expect, test, type Page } from '@playwright/test';

test.describe.configure({ timeout: 90_000 });

/**
 * Reader pane focus and draft retention (follow-up to UI-03/UI-04).
 *
 * Closing the notes margin from its own Close button or Escape unmounted the
 * focused control, so focus fell back to `<body>`; it now returns to the toolbar
 * toggle that owns the pane. The annotations flyout gets the same treatment.
 *
 * The margin's inline editor also lost its text when a save failed after the
 * editor unmounted. Every edit is now kept as a per-note draft, restored with a
 * visible retry when that note is opened again.
 */

function trackPageErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  return errors;
}

function notesToggle(page: Page) {
  return page.locator('.reader__toolbar').getByRole('button', { name: 'Notes', exact: true });
}

function briefToggle(page: Page) {
  return page.locator('.reader__toolbar').getByRole('button', { name: 'Brief', exact: true });
}

function annotationsToggle(page: Page) {
  return page.locator('.reader__toolbar').getByRole('button', { name: 'Annotations', exact: true });
}

function notesPanel(page: Page) {
  return page.locator('#reader-notes');
}

async function openSeededReader(page: Page, sourceId: string, title: string): Promise<void> {
  await page.goto(`/#/reader/${sourceId}`);
  await expect(page.locator('.reader__title')).toHaveText(title, { timeout: 60_000 });
}

async function openNotes(page: Page): Promise<void> {
  await notesToggle(page).click();
  await expect(notesToggle(page)).toHaveAttribute('aria-expanded', 'true');
  await expect(notesPanel(page)).toBeVisible();
}

test('closing the notes margin returns focus to the Notes toggle', async ({ page }) => {
  const errors = trackPageErrors(page);

  await openSeededReader(page, 'src-002', 'Attention Is All You Need');
  await openNotes(page);
  await notesPanel(page).getByRole('button', { name: 'Close notes panel' }).click();

  await expect(notesPanel(page)).toHaveCount(0);
  await expect(notesToggle(page)).toBeFocused();

  expect(errors, `pageerror: ${errors.join(' | ')}`).toEqual([]);
});

test('Escape closing the notes margin returns focus to the Notes toggle', async ({ page }) => {
  const errors = trackPageErrors(page);

  await openSeededReader(page, 'src-002', 'Attention Is All You Need');
  // Escape closes the brief before the notes margin, so take the brief out of
  // the way: this test is about the margin's own close path.
  if ((await briefToggle(page).getAttribute('aria-expanded')) === 'true') {
    await briefToggle(page).click();
    await expect(briefToggle(page)).toHaveAttribute('aria-expanded', 'false');
  }
  await openNotes(page);

  // Focus inside the panel (not a text field, which keeps its own Escape).
  await notesPanel(page)
    .getByRole('button', { name: /Reading list for retrieval chapter/ })
    .focus();
  await page.keyboard.press('Escape');

  await expect(notesPanel(page)).toHaveCount(0);
  await expect(notesToggle(page)).toBeFocused();

  expect(errors, `pageerror: ${errors.join(' | ')}`).toEqual([]);
});

test('Escape closing the annotations flyout returns focus to the Annotations toggle', async ({
  page,
}) => {
  const errors = trackPageErrors(page);

  // Below 1100 px the reader uses the glyph rail and the annotations flyout.
  await page.setViewportSize({ width: 1000, height: 800 });
  await openSeededReader(
    page,
    'src-001',
    'Sparse Routing in Transformer Language Models: An Empirical Study',
  );

  await expect(annotationsToggle(page)).toBeVisible();
  await annotationsToggle(page).click();
  await expect(annotationsToggle(page)).toHaveAttribute('aria-expanded', 'true');
  const flyout = page.locator('#reader-annotations');
  await expect(flyout).toBeVisible();

  await flyout.getByRole('button', { name: 'All', exact: true }).focus();
  await page.keyboard.press('Escape');

  await expect(flyout).toHaveCount(0);
  await expect(annotationsToggle(page)).toBeFocused();

  expect(errors, `pageerror: ${errors.join(' | ')}`).toEqual([]);
});

test('a note edit a failed save kept is restored and flagged on reopen', async ({ page }) => {
  const errors = trackPageErrors(page);
  const retained = 'A draft an earlier save did not take.\n\n[@vaswani2017attention]';

  // A draft left behind by a save that failed while the editor was unmounting.
  await page.addInitScript((body: string) => {
    window.localStorage.setItem(
      'researchSpace.readerNoteDraft.note-002',
      JSON.stringify({
        title: 'Reading list for retrieval chapter',
        body,
        updatedAt: new Date().toISOString(),
      }),
    );
  }, retained);

  await openSeededReader(page, 'src-002', 'Attention Is All You Need');
  await openNotes(page);

  const row = notesPanel(page).getByRole('button', {
    name: /Reading list for retrieval chapter/,
  });
  await expect(row).toContainText('Unsaved draft');
  await row.click();

  const editor = notesPanel(page).locator('.reader-notes__editor');
  await expect(editor.getByRole('textbox', { name: 'Note body, Markdown' })).toHaveValue(retained);

  // The retry succeeds against the seeded repository, so the edit is kept and
  // the draft is gone once it is saved.
  await expect(editor.locator('.reader-notes__save-state')).toHaveText('Saved');
  const stored = await page.evaluate(() =>
    window.localStorage.getItem('researchSpace.readerNoteDraft.note-002'),
  );
  expect(stored).toBeNull();

  expect(errors, `pageerror: ${errors.join(' | ')}`).toEqual([]);
});
