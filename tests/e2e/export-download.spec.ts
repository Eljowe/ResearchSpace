import { expect, test, type Download, type Locator, type Page } from '@playwright/test';

/**
 * A real export file, not just the dialog (browser mode).
 *
 * The export dialog builds the whole document and then hands it to
 * `createBrowserFileStore().saveText`, which clicks an `<a download>` on a Blob
 * object URL. Chromium turns that into a real download, so this spec captures
 * the `download` event, reads the bytes and checks the citation entry and the
 * chosen format — the existing dialog assertions in
 * `tests/e2e/usability/library.spec.ts` stay as they are.
 */

const SEEDED = 6;
const CITE_KEY = 'okafor2024sparse';
const TITLE = 'Sparse Routing in Transformer Language Models: An Empirical Study';

/** Read a captured download to UTF-8 text without touching Node's fs. */
async function readDownload(download: Download): Promise<string> {
  const stream = await download.createReadStream();
  const chunks: Uint8Array[] = [];
  for await (const chunk of stream) {
    chunks.push(new Uint8Array(chunk));
  }
  const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder('utf-8').decode(bytes);
}

async function openExportDialog(page: Page): Promise<Locator> {
  await page.goto('/#/');
  // The first paint can be slow on a cold Vite server; the rest is normal.
  await expect(page.locator('tbody tr.library-row')).toHaveCount(SEEDED, { timeout: 60_000 });

  await page.getByRole('button', { name: 'Export', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Export references' });
  await expect(dialog).toBeVisible();
  await expect(dialog.locator('.export-dialog__count')).toContainText(`6 of ${SEEDED} sources`);
  return dialog;
}

/** Press Export and return the download the browser performed. */
async function exportAndCapture(page: Page, dialog: Locator): Promise<Download> {
  const pending = page.waitForEvent('download');
  await dialog.getByRole('button', { name: 'Export', exact: true }).click();
  const download = await pending;
  expect(await download.failure()).toBeNull();
  return download;
}

test('exporting BibTeX downloads a real .bib file with the cited entry', async ({ page }) => {
  test.setTimeout(120_000);

  const dialog = await openExportDialog(page);
  await dialog.getByText('BibTeX', { exact: true }).click();
  await expect(dialog.locator('.export-dialog__count')).toContainText('BibTeX');

  const download = await exportAndCapture(page, dialog);
  expect(download.suggestedFilename()).toMatch(/^library-\d{4}-\d{2}-\d{2}\.bib$/);

  const text = await readDownload(download);
  // One `@type{key,` entry per source, keyed by the note citation key.
  expect(text.match(/^@/gm)?.length, 'one BibTeX entry per source').toBe(SEEDED);
  expect(text).toContain(`@article{${CITE_KEY},`);
  expect(text).toContain(`title = {{${TITLE}}}`);
  expect(text).toContain('author = {Okafor, Mira and Lindqvist, Tomas and Raman, Priya}');
  expect(text).toContain('year = {2024}');
  expect(text).toContain('journal = {Transactions on Machine Learning Research}');

  // The dialog reports the same file it saved.
  const result = dialog.locator('.export-dialog__result');
  await expect(result).toContainText('BibTeX');
  await expect(result).toContainText('6 items');
  await expect(result.locator('.export-dialog__file')).toHaveText(download.suggestedFilename());
});

test('exporting RIS downloads a .ris file with the same citation key', async ({ page }) => {
  test.setTimeout(120_000);

  const dialog = await openExportDialog(page);
  await dialog.getByText('RIS', { exact: true }).click();
  await expect(dialog.locator('.export-dialog__count')).toContainText('RIS');

  const download = await exportAndCapture(page, dialog);
  expect(download.suggestedFilename()).toMatch(/^library-\d{4}-\d{2}-\d{2}\.ris$/);

  const text = await readDownload(download);
  expect(text.match(/^TY {2}- /gm)?.length, 'one RIS record per source').toBe(SEEDED);
  expect(text).toContain('TY  - JOUR');
  expect(text).toContain(`ID  - ${CITE_KEY}`);
  expect(text).toContain('AU  - Okafor, Mira');
  expect(text).toContain(`TI  - ${TITLE}`);
  expect(text).toContain('JO  - Transactions on Machine Learning Research');
  expect(text.match(/^ER {2}- /gm)?.length, 'every record is terminated').toBe(SEEDED);

  await expect(dialog.locator('.export-dialog__result')).toContainText('RIS');
});
