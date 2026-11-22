import { expect, test, type Page } from '@playwright/test';

// The lazy reader chunk (including pdf.js) is transformed on first navigation.
test.describe.configure({ timeout: 90_000 });

const STUB_TITLE = 'Sparse Routing in Transformer Language Models: An Empirical Study';
const CITED_SENTENCE =
  'Sparse routing has become a practical way to scale transformer language models without a proportional increase in computation.';

/** Collect uncaught page errors; the test asserts the list stayed empty. */
function trackPageErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  return errors;
}

async function createProject(page: Page, name: string): Promise<void> {
  await page.getByRole('button', { name: /^Project:/ }).click();
  await page.getByRole('button', { name: 'New project…' }).click();
  const form = page.getByRole('form', { name: 'New project' });
  await form.getByRole('textbox', { name: 'New project' }).fill(name);
  await form.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(page.getByText('This project has no papers yet')).toBeVisible();
}

async function openStubReader(page: Page): Promise<void> {
  await page.goto('/#/reader/src-001');
  await expect(page.locator('.reader__title')).toHaveText(STUB_TITLE, { timeout: 20_000 });
}

/**
 * Cite a sentence from the stub article into a new note, then follow the note's
 * Jump to passage back to the reader. Everything runs in browser mode against
 * the mocked IPC: the stub has a real text layer and char ranges, so the anchor
 * path is the same one a PDF selection uses.
 */
test('citing a stub sentence anchors it and the note can jump back', async ({ page }) => {
  const errors = trackPageErrors(page);

  await page.goto('/#/');
  await createProject(page, 'Reading');
  await openStubReader(page);

  const sentence = page.locator('.doc__sentence', { hasText: 'Sparse routing has become' });
  await expect(sentence).toBeVisible();
  await sentence.selectText();
  // A selection made by the mouse ends with this event; the reader reports it.
  await page.dispatchEvent('.reader-doc__scroll', 'mouseup');

  const toolbar = page.getByRole('toolbar', { name: 'Selection actions' });
  await expect(toolbar).toBeVisible();
  await toolbar.getByRole('button', { name: 'Cite passage', exact: true }).click();

  const composer = toolbar.getByRole('group', { name: 'Cite passage' });
  await expect(composer).toBeVisible();
  await expect(composer.getByRole('combobox', { name: 'Note' })).toHaveValue('new');
  await composer.getByRole('textbox', { name: 'Locator (optional)' }).fill('p. 2');
  await composer.getByRole('button', { name: 'Cite passage', exact: true }).click();

  await expect(toolbar.locator('.selection-toolbar__confirmed')).toContainText('Cited in');
  await expect(toolbar.locator('.selection-toolbar__confirmed')).toContainText(
    'Quote from Sparse Routing',
  );

  await toolbar.getByRole('link', { name: 'Open note' }).click();
  const editor = page.getByRole('region', { name: 'Note editor' });
  await expect(editor.getByRole('textbox', { name: 'Note title' })).toHaveValue(
    'Quote from Sparse Routing in Transformer Language Models: An Empirical Study',
  );
  const body = editor.getByRole('textbox', { name: 'Note body, Markdown' });
  await expect(body).toHaveValue(new RegExp(CITED_SENTENCE.replace(/[.?]/g, '\\$&')));
  await expect(body).toHaveValue(/\[@okafor2024sparse, p\. 2\]/);

  const cited = page.getByRole('region', { name: 'Cited passages' });
  await expect(cited).toContainText(CITED_SENTENCE);
  await cited.getByRole('link', { name: /Jump to passage/ }).click();

  await expect(page).toHaveURL(/#\/reader\/src-001\?focus=/);
  const focused = page.locator('.doc__sentence--focus');
  await expect(focused).toContainText('Sparse routing has become', { timeout: 20_000 });
  await expect(focused).toHaveAttribute('data-cited-passage', 'true');

  expect(errors, `pageerror: ${errors.join(' | ')}`).toEqual([]);
});
