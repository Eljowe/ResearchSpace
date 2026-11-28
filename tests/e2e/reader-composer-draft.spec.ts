import { expect, test, type Page } from '@playwright/test';

/**
 * Regression for UI-04: text typed into the reader's notes composer used to be
 * lost when the margin closed or the paper changed. The composer now keeps a
 * per-paper draft, restored on reopen, with an explicit Discard.
 */

test.describe.configure({ timeout: 90_000 });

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
  return page.locator('.rail__nav').getByRole('link', { name, exact: true });
}

function paperLink(page: Page, title: string) {
  return page.locator('.table').getByRole('link', { name: title, exact: true });
}

function composer(page: Page) {
  return notesPanel(page).getByRole('form', { name: 'New note on this paper' });
}

async function openSeededReader(page: Page, sourceId: string, title: string): Promise<void> {
  await page.goto(`/#/reader/${sourceId}`);
  await expect(page.locator('.reader__title')).toHaveText(title, { timeout: 60_000 });
}

async function openNotes(page: Page): Promise<void> {
  if ((await notesToggle(page).getAttribute('aria-expanded')) !== 'true') {
    await notesToggle(page).click();
  }
  await expect(notesPanel(page)).toBeVisible();
}

test('a composer draft survives closing the margin, switching papers and a discard', async ({
  page,
}) => {
  const errors = trackPageErrors(page);

  await openSeededReader(page, 'src-002', 'Attention Is All You Need');
  await openNotes(page);

  const titleA = composer(page).getByRole('textbox', { name: 'Note title' });
  const bodyA = composer(page).getByRole('textbox', { name: 'Note body, Markdown' });
  await titleA.fill('Kept draft');
  await bodyA.fill('Draft body for src-002.');

  // Close the margin; the panel unmounts, so only the stored draft remains.
  await notesPanel(page).getByRole('button', { name: 'Close notes panel' }).click();
  await expect(notesPanel(page)).toHaveCount(0);
  await openNotes(page);
  await expect(composer(page).getByRole('textbox', { name: 'Note title' })).toHaveValue(
    'Kept draft',
  );
  await expect(composer(page).getByRole('textbox', { name: 'Note body, Markdown' })).toHaveValue(
    'Draft body for src-002.',
  );

  // Another paper has its own composer state and must not see draft A.
  await navLink(page, 'Library').click();
  await paperLink(page, 'The Unreasonable Effectiveness of Data').click();
  await expect(page.locator('.reader__title')).toHaveText('The Unreasonable Effectiveness of Data');
  await expect(notesPanel(page)).toBeVisible();
  await expect(composer(page).getByRole('textbox', { name: 'Note title' })).toHaveValue('');
  await expect(composer(page).getByRole('textbox', { name: 'Note body, Markdown' })).toHaveValue(
    '',
  );

  // Back on src-002 the draft is still there, and Discard clears it for good.
  await navLink(page, 'Library').click();
  await paperLink(page, 'Attention Is All You Need').click();
  await expect(page.locator('.reader__title')).toHaveText('Attention Is All You Need');
  await expect(composer(page).getByRole('textbox', { name: 'Note body, Markdown' })).toHaveValue(
    'Draft body for src-002.',
  );

  await composer(page).getByRole('button', { name: 'Discard' }).click();
  await expect(composer(page).getByRole('textbox', { name: 'Note title' })).toHaveValue('');
  await expect(composer(page).getByRole('textbox', { name: 'Note body, Markdown' })).toHaveValue(
    '',
  );

  await notesPanel(page).getByRole('button', { name: 'Close notes panel' }).click();
  await openNotes(page);
  await expect(composer(page).getByRole('textbox', { name: 'Note body, Markdown' })).toHaveValue(
    '',
  );

  expect(errors, `pageerror: ${errors.join(' | ')}`).toEqual([]);
});

