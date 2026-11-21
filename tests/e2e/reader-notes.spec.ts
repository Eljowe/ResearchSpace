import { expect, test, type Page } from '@playwright/test';

// The first navigation transforms the lazy reader chunk (including pdf.js) on a
// cold Vite server; allow more than the default 30 s on this machine.
test.describe.configure({ timeout: 90_000 });

/**
 * Reader notes margin in browser mode (TASKS M2-02 notes margin integration).
 *
 * The unit suite covers the pure joins in `readerNotesModel`; these specs drive
 * the real component tree against the mocked IPC: the panel toggles from the
 * reader toolbar, the composer writes a note that is genuinely backlinked to
 * the open paper through its `[@citeKey]` marker, inline edits flush when the
 * panel unmounts, and a paper that is not in the library never falls back to
 * the sample article's cite key.
 *
 * The in-memory repository is seeded from `src/db/seed.ts`, so `src-002`
 * ("Attention Is All You Need") starts with `note-002` referencing it. Nothing
 * here needs a downloaded PDF or the desktop shell.
 */

/** Collect uncaught page errors; each test asserts the list stayed empty. */
function trackPageErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  return errors;
}

function notesToggle(page: Page) {
  return page.locator('.reader__toolbar').getByRole('button', { name: 'Notes', exact: true });
}

function notesPanel(page: Page) {
  return page.locator('#reader-notes');
}

function navLink(page: Page, name: string) {
  // Scope to the primary rail: the reader toolbar also has a "Library" link.
  return page.locator('.rail__nav').getByRole('link', { name, exact: true });
}

function paperLink(page: Page, title: string) {
  return page.locator('.table').getByRole('link', { name: title, exact: true });
}

/** Opens a seeded paper and waits for the live title, not the demo fallback. */
async function openSeededReader(page: Page, sourceId: string, title: string): Promise<void> {
  await page.goto(`/#/reader/${sourceId}`);
  // The lazy route chunk is fetched on the first navigation; allow for a cold
  // Vite transform rather than the default 5 s assertion timeout.
  await expect(page.locator('.reader__title')).toHaveText(title, { timeout: 20_000 });
}

async function openNotes(page: Page) {
  await notesToggle(page).click();
  await expect(notesToggle(page)).toHaveAttribute('aria-expanded', 'true');
  await expect(notesPanel(page)).toBeVisible();
}

test('a seeded paper opens with its notes, and the margin toggles', async ({ page }) => {
  const errors = trackPageErrors(page);

  await openSeededReader(page, 'src-002', 'Attention Is All You Need');
  // Browser mode cannot read the stored file: the document pane says so and
  // does not fall back to the sample article.
  await expect(
    page
      .locator('.reader-doc')
      .getByText(
        "Stored PDFs open only in the desktop app. This browser preview cannot show the paper's file.",
      ),
  ).toBeVisible();
  await expect(page.locator('.reader-doc .reader-pane-state__code')).toHaveText('E_NOT_FOUND');
  await expect(page.locator('.reader-doc .doc__title')).toHaveCount(0);
  await expect(page.getByText('This paper is not in the library.')).toHaveCount(0);

  await expect(notesToggle(page)).toHaveAttribute('aria-expanded', 'false');
  await expect(notesPanel(page)).toHaveCount(0);

  await openNotes(page);
  const panel = notesPanel(page);
  await expect(panel.getByText('1 on this paper')).toBeVisible();

  // `note-002` cites `[@vaswani2017attention]`, so it is really linked to src-002.
  await expect(
    panel.getByRole('button', { name: /Reading list for retrieval chapter/ }),
  ).toBeVisible();
  // And the sample article's own note is not borrowed for this paper.
  await expect(
    panel.getByRole('button', { name: /Routing stability depends on the auxiliary loss/ }),
  ).toHaveCount(0);

  await notesToggle(page).click();
  await expect(notesToggle(page)).toHaveAttribute('aria-expanded', 'false');
  await expect(notesPanel(page)).toHaveCount(0);

  expect(errors, `pageerror: ${errors.join(' | ')}`).toEqual([]);
});

test('a note written in the margin is linked to the open paper', async ({ page }) => {
  const errors = trackPageErrors(page);

  await openSeededReader(page, 'src-002', 'Attention Is All You Need');
  await openNotes(page);
  const panel = notesPanel(page);

  const composer = panel.getByRole('form', { name: 'New note on this paper' });
  await composer.getByRole('textbox', { name: 'Note title' }).fill('Margin note on attention');
  await composer
    .getByRole('textbox', { name: 'Note body, Markdown' })
    .fill('The dot product scales with the square root of d_k.');
  await composer.getByRole('button', { name: 'Save note' }).click();

  await expect(panel.getByText('Saved. It also appears on the Notes page.')).toBeVisible();
  await expect(panel.getByText('2 on this paper')).toBeVisible();
  await expect(panel.getByRole('button', { name: /Margin note on attention/ })).toBeVisible();

  // The note is an ordinary note, filed with the same marker the Notes screen
  // uses, so its source reference is derived from the body rather than faked.
  await navLink(page, 'Notes').click();
  const editor = page.getByRole('region', { name: 'Note editor' });
  await expect(editor.getByRole('textbox', { name: 'Note title' })).toHaveValue(
    'Margin note on attention',
  );
  await expect(editor.getByRole('textbox', { name: 'Note body, Markdown' })).toHaveValue(
    'The dot product scales with the square root of d_k.\n\n[@vaswani2017attention]',
  );

  expect(errors, `pageerror: ${errors.join(' | ')}`).toEqual([]);
});

test('an inline edit survives leaving the panel and switching papers', async ({ page }) => {
  const errors = trackPageErrors(page);

  await openSeededReader(page, 'src-002', 'Attention Is All You Need');
  await openNotes(page);
  await notesPanel(page)
    .getByRole('button', { name: /Reading list for retrieval chapter/ })
    .click();

  const editor = notesPanel(page).locator('.reader-notes__editor');
  const body = editor.getByRole('textbox', { name: 'Note body, Markdown' });
  const original = await body.inputValue();
  const edited = `${original}\n\nReader edit survives navigation.`;
  await body.fill(edited);
  await expect(editor.locator('.reader-notes__save-state')).toHaveText('Unsaved changes');

  // Leave before the 800 ms autosave: unmounting the editor must flush the edit.
  await navLink(page, 'Library').click();
  await paperLink(page, 'Attention Is All You Need').click();
  await expect(page.locator('.reader__title')).toHaveText('Attention Is All You Need');
  // The open state is remembered for the session.
  await expect(notesPanel(page)).toBeVisible();

  await notesPanel(page)
    .getByRole('button', { name: /Reading list for retrieval chapter/ })
    .click();
  await expect(
    notesPanel(page)
      .locator('.reader-notes__editor')
      .getByRole('textbox', { name: 'Note body, Markdown' }),
  ).toHaveValue(edited);

  // A different paper shows only its own backlinks; the edited note is not
  // carried over to src-004, which nothing cites.
  await navLink(page, 'Library').click();
  await paperLink(page, 'The Unreasonable Effectiveness of Data').click();
  await expect(page.locator('.reader__title')).toHaveText('The Unreasonable Effectiveness of Data');
  await expect(notesPanel(page)).toBeVisible();
  await expect(notesPanel(page).getByText(/No notes on this paper yet/)).toBeVisible();
  await expect(notesPanel(page).getByText('Reader edit survives navigation.')).toHaveCount(0);

  expect(errors, `pageerror: ${errors.join(' | ')}`).toEqual([]);
});

test('a paper outside the library is not linked to the sample cite key', async ({ page }) => {
  const errors = trackPageErrors(page);

  await page.goto('/#/reader/source-that-does-not-exist');
  await expect(page.locator('.reader__title')).toHaveText('Paper not found');
  // A genuine miss stays honest and keeps the demo article off the pane.
  await expect(
    page.locator('.reader-doc').getByText('This paper is not in the library.'),
  ).toBeVisible();
  await expect(page.locator('.reader-doc .doc__title')).toHaveCount(0);

  await openNotes(page);
  const panel = notesPanel(page);
  await expect(panel.getByText(/No notes on this paper yet/)).toBeVisible();
  await expect(
    panel.getByText('This paper is not in the library, so a saved note will not be linked to it.'),
  ).toBeVisible();

  const composer = panel.getByRole('form', { name: 'New note on this paper' });
  await composer.getByRole('textbox', { name: 'Note title' }).fill('Unlinked observation');
  await composer
    .getByRole('textbox', { name: 'Note body, Markdown' })
    .fill('This note has no paper reference.');
  await composer.getByRole('button', { name: 'Save note' }).click();

  await expect(
    panel.getByText(
      'Saved. This paper is not in the library, so the note could not be linked to it.',
    ),
  ).toBeVisible();
  // Nothing was backlinked, so the panel stays empty rather than inventing a row.
  await expect(panel.getByText(/No notes on this paper yet/)).toBeVisible();

  // The note exists as a normal note and carries no sample citation marker.
  await navLink(page, 'Notes').click();
  const editor = page.getByRole('region', { name: 'Note editor' });
  await expect(editor.getByRole('textbox', { name: 'Note title' })).toHaveValue(
    'Unlinked observation',
  );
  await expect(editor.getByRole('textbox', { name: 'Note body, Markdown' })).toHaveValue(
    'This note has no paper reference.',
  );

  expect(errors, `pageerror: ${errors.join(' | ')}`).toEqual([]);
});
