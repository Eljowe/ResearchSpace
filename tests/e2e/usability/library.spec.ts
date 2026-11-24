import { expect, test, type Page } from '@playwright/test';

/**
 * Usability pass A (browser mode, mocked Tauri IPC).
 *
 * One test per user-facing flow on the Library screen. Every flow collects
 * `pageerror` and `console.error` and fails if either appears. Screenshots land
 * in `.hallmark/usability/`. Each flow also runs a programmatic oddity scan
 * (horizontal text overflow, zero-height text boxes, undersized visible
 * buttons) and logs the result; only the page/console errors fail a test.
 */

const SCREENSHOT_DIR = '.hallmark/usability';

const SWITCH_TITLE =
  'Switch Transformers: Scaling to Trillion Parameter Models with Simple and Efficient Sparsity';
const IMAGE_TITLE = 'An Image is Worth 16x16 Words: Transformers for Image Recognition at Scale';

interface OddityReport {
  horizontalOverflow: { count: number; samples: string[] };
  zeroHeightWithText: { count: number; samples: string[] };
  smallButtons: { count: number; samples: string[] };
}

function trackErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(`pageerror: ${error.message}`));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(`console.error: ${message.text()}`);
  });
  return errors;
}

async function shoot(page: Page, name: string): Promise<void> {
  await page.screenshot({ path: `${SCREENSHOT_DIR}/${name}`, fullPage: true });
}

/**
 * Programmatically detectable visual oddities. These are reported, not
 * asserted: no library screen is the place to fail a journey over a 20px tag
 * button, but the list is the evidence the usability pass needs.
 */
async function scanOddities(page: Page, flow: string): Promise<void> {
  const report = await page.evaluate((): OddityReport => {
    const summarize = (items: string[]): { count: number; samples: string[] } => ({
      count: items.length,
      samples: items.slice(0, 15),
    });

    const elements = Array.from(document.body.querySelectorAll<HTMLElement>('*'));

    const describe = (element: HTMLElement): string => {
      const className =
        element.classList.length === 0
          ? ''
          : `.${Array.from(element.classList).slice(0, 2).join('.')}`;
      const text = (element.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 45);
      return `${element.tagName.toLowerCase()}${className} "${text}"`;
    };

    /** Rendered on screen, including every ancestor's display/visibility. */
    const rendered = (element: HTMLElement): boolean => {
      if (element.getClientRects().length === 0) return false;
      for (let node: HTMLElement | null = element; node !== null; node = node.parentElement) {
        const style = getComputedStyle(node);
        if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
          return false;
        }
      }
      return true;
    };

    const visible = (element: HTMLElement): boolean => {
      if (!rendered(element)) return false;
      const rect = element.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };

    const horizontalOverflow: string[] = [];
    const zeroHeightWithText: string[] = [];
    const smallButtons: string[] = [];

    for (const element of elements) {
      const text = (element.textContent ?? '').replace(/\s+/g, ' ').trim();

      if (text.length > 0 && rendered(element)) {
        const rect = element.getBoundingClientRect();
        if (rect.height <= 0.5) zeroHeightWithText.push(describe(element));
      }

      // Controls are skipped here: their decorative ::before crop marks sit
      // outside the border box and inflate scrollWidth without any text
      // overflowing. Label overflow on controls is rare; the button size scan
      // below still reports the small ones.
      const isControl = ['BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'OPTION'].includes(
        element.tagName,
      );
      if (!isControl && visible(element) && text.length > 0 && element.clientWidth > 0) {
        const style = getComputedStyle(element);
        const clipsHorizontally = ['auto', 'scroll', 'hidden', 'clip'].includes(style.overflowX);
        const hasDirectText = Array.from(element.childNodes).some(
          (node) => node.nodeType === Node.TEXT_NODE && (node.textContent ?? '').trim().length > 0,
        );
        if (!clipsHorizontally && hasDirectText && element.scrollWidth > element.clientWidth + 1) {
          horizontalOverflow.push(
            `${describe(element)} sw=${element.scrollWidth} cw=${element.clientWidth}`,
          );
        }
      }

      if (element.tagName === 'BUTTON' && visible(element)) {
        const rect = element.getBoundingClientRect();
        if (rect.width < 24 || rect.height < 24) {
          const label = (element.getAttribute('aria-label') ?? element.textContent ?? '')
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 40);
          smallButtons.push(
            `${describe(element)} ${Math.round(rect.width)}x${Math.round(rect.height)} "${label}"`,
          );
        }
      }
    }

    return {
      horizontalOverflow: summarize(horizontalOverflow),
      zeroHeightWithText: summarize(zeroHeightWithText),
      smallButtons: summarize(smallButtons),
    };
  });

  console.log(`[oddities] ${flow}: ${JSON.stringify(report)}`);
}

test('flow 1: library overview at 1440 and 1100', async ({ page }) => {
  test.setTimeout(90_000);
  const errors = trackErrors(page);

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/');

  const rows = page.locator('tbody tr.library-row');
  await expect(rows.first()).toBeVisible();
  const rowCount = await rows.count();
  expect(rowCount).toBe(6);

  // The header's two counts both describe the six seeded rows.
  const header = page.locator('.page__sub');
  await expect(header).toContainText(`${rowCount} shown`);
  await expect(header).toContainText(`${rowCount} in this session`);

  await shoot(page, 'library-1440.png');
  await scanOddities(page, 'flow1-1440');

  await page.setViewportSize({ width: 1100, height: 800 });
  await expect(rows.first()).toBeInViewport();

  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(1);

  await shoot(page, 'library-1100.png');
  await scanOddities(page, 'flow1-1100');

  expect(errors, errors.join('\n')).toEqual([]);
});

test('flow 2: status filter, sort, selection, keyboard', async ({ page }) => {
  test.setTimeout(90_000);
  const errors = trackErrors(page);

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/');

  const rows = page.locator('tbody tr.library-row');
  await expect(rows).toHaveCount(6);
  const statusFilter = page.getByRole('group', { name: 'Filter sources by reading status' });

  await statusFilter.getByRole('button', { name: 'Read', exact: true }).click();
  await expect(rows).toHaveCount(4);
  console.log('flow2: status chip filter narrowed rows to 4');
  await statusFilter.getByRole('button', { name: 'Any status', exact: true }).click();
  await expect(rows).toHaveCount(6);
  console.log('flow2: the "Any status" chip restored all 6 rows');

  const firstTitle = rows.first().locator('.source-title');
  await expect(firstTitle).toHaveText(SWITCH_TITLE);
  await page.locator('#library-sort').selectOption({ label: 'Title (A–Z)' });
  await expect(firstTitle).toHaveText(IMAGE_TITLE);
  console.log(`flow2: sort changed the first row to "${IMAGE_TITLE}"`);

  // A row click (not the title link) selects it and updates the inspector.
  await rows.first().locator('td.library-table__cell--authors').click();
  await expect(rows.first()).toHaveAttribute('aria-current', 'true');
  await expect(page.locator('.library-inspector__title')).toHaveText(IMAGE_TITLE);
  console.log('flow2: clicking a row selected it and the inspector followed');

  const list = page.locator('.library-table__scroll');
  await list.focus();
  await page.keyboard.press('j');
  await expect(rows.nth(1)).toHaveAttribute('aria-current', 'true');
  console.log('flow2: j moved the selection down one row');
  await page.keyboard.press('k');
  await expect(rows.first()).toHaveAttribute('aria-current', 'true');
  console.log('flow2: k moved the selection back up one row');

  await scanOddities(page, 'flow2');
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/\/reader\/src-006$/);
  await expect(page.locator('.reader')).toBeVisible();
  console.log('flow2: Enter opened the reader for the selected row');

  expect(errors, errors.join('\n')).toEqual([]);
});

test('opening a paper while the view write is pending still opens the reader', async ({ page }) => {
  test.setTimeout(90_000);
  const errors = trackErrors(page);

  // The view reaches the URL after a settle delay; a fake clock lets the test
  // fire that write while the reader's lazy chunk is still loading.
  await page.clock.install();
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/');

  const rows = page.locator('tbody tr.library-row');
  await expect(rows).toHaveCount(6);

  // A row click schedules the write; nothing has been committed yet.
  await rows.first().locator('td.library-table__cell--authors').click();
  await expect(rows.first()).toHaveAttribute('aria-current', 'true');

  const list = page.locator('.library-table__scroll');
  await list.focus();
  await page.keyboard.press('Enter');

  // Let any surviving settle timer fire mid-navigation.
  await page.clock.runFor(200);

  await expect(page).toHaveURL(/\/reader\/src-\d+$/);
  await expect(page.locator('.reader')).toBeVisible();

  expect(errors, errors.join('\n')).toEqual([]);
});

test('opening from the title link while the view write is pending still opens the reader', async ({
  page,
}) => {
  test.setTimeout(90_000);
  const errors = trackErrors(page);

  // The title is a router `Link`: it navigates on its own, so this checks the
  // link's own onClick settles the write rather than relying on the toolbar
  // and keyboard paths.
  await page.clock.install();
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/');

  const rows = page.locator('tbody tr.library-row');
  await expect(rows).toHaveCount(6);

  // A row click schedules the write; nothing has been committed yet.
  await rows.first().locator('td.library-table__cell--authors').click();
  await expect(rows.first()).toHaveAttribute('aria-current', 'true');

  await rows.first().locator('a.source-title').click();

  // Let any surviving settle timer fire mid-navigation.
  await page.clock.runFor(200);

  await expect(page).toHaveURL(/\/reader\/src-\d+$/);
  await expect(page.locator('.reader')).toBeVisible();

  expect(errors, errors.join('\n')).toEqual([]);
});

test('flow 3: metadata panel on the long-titled paper at 1100', async ({ page }) => {
  test.setTimeout(90_000);
  const errors = trackErrors(page);

  await page.setViewportSize({ width: 1100, height: 800 });
  await page.goto('/');

  const row = page.locator('tbody tr.library-row').filter({ hasText: SWITCH_TITLE });
  await row.getByRole('button', { name: 'Edit metadata' }).click();

  const inspector = page.locator('.library-inspector');
  await expect(inspector).toBeVisible();
  await inspector.evaluate((element) => element.scrollIntoView({ block: 'start' }));

  const panel = await inspector.evaluate((element) => ({
    overflowY: getComputedStyle(element).overflowY,
    clientHeight: element.clientHeight,
    scrollHeight: element.scrollHeight,
  }));
  expect(panel.overflowY).toBe('auto');
  expect(panel.scrollHeight).toBeGreaterThan(panel.clientHeight);

  const save = page.getByRole('button', { name: 'Save metadata' });
  await expect(save).toBeVisible();
  await expect(save).toBeInViewport();

  await shoot(page, 'metadata-1100.png');
  await scanOddities(page, 'flow3');

  expect(errors, errors.join('\n')).toEqual([]);
});

test('flow 4: add and remove a tag', async ({ page }) => {
  test.setTimeout(90_000);
  const errors = trackErrors(page);

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/');

  const row = page.locator('tbody tr.library-row').filter({ hasText: SWITCH_TITLE });
  await row.getByRole('button', { name: 'Edit metadata' }).click();

  const tagInput = page.getByRole('textbox', { name: 'Add tag' });
  await tagInput.fill('usability');
  await tagInput.press('Enter');

  const tagFilter = page.getByRole('group', { name: 'Filter by tag' });
  await expect(tagFilter.getByRole('button', { name: 'usability' })).toBeVisible();
  await expect(row.locator('.library-row__tags')).toHaveAttribute('title', /usability/);
  console.log('flow4: tag appeared on the row and in the tag filter');

  await page.getByRole('button', { name: 'Remove tag usability' }).click();
  await expect(tagFilter.getByRole('button', { name: 'usability' })).toHaveCount(0);
  await expect(row.locator('.library-row__tags')).not.toHaveAttribute('title', /usability/);
  console.log('flow4: tag removed from the row and the tag filter');

  await scanOddities(page, 'flow4');

  expect(errors, errors.join('\n')).toEqual([]);
});

test('flow 6: import dialog modes, URL error, Escape', async ({ page }) => {
  test.setTimeout(90_000);
  const errors = trackErrors(page);

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/');
  await page.locator('.page__actions').getByRole('button', { name: 'Import', exact: true }).click();

  const dialog = page.getByRole('dialog', { name: 'Import papers' });
  await expect(dialog).toBeVisible();

  // The three input modes in browser mode: drop zone, file picker, URL field.
  await expect(dialog.getByText('Drop PDFs here, or browse')).toBeVisible();
  await expect(dialog.locator('input[type="file"]')).toHaveCount(1);
  await expect(dialog.getByRole('tab', { name: 'Files' })).toHaveAttribute('aria-selected', 'true');
  await dialog.getByRole('tab', { name: 'URL' }).click();
  await expect(dialog.getByRole('tab', { name: 'URL' })).toHaveAttribute('aria-selected', 'true');
  await expect(dialog.getByRole('textbox', { name: 'PDF or article URL' })).toBeVisible();

  await shoot(page, 'import-dialog.png');

  await dialog.getByRole('textbox', { name: 'PDF or article URL' }).fill('not a url');
  await dialog.getByRole('button', { name: 'Add to queue' }).click();
  const alert = dialog.getByRole('alert');
  // The parser treats whitespace as a separator, so "not a url" reports each
  // token; the inline error itself is what this flow checks.
  await expect(alert).toContainText('Not an https:// URL');
  await expect(alert.locator('li')).toHaveCount(3);
  await shoot(page, 'import-url-error.png');
  await scanOddities(page, 'flow6');

  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  console.log('flow6: Escape closed the import dialog');

  expect(errors, errors.join('\n')).toEqual([]);
});

test('flow 7: Find duplicates is honest in browser mode', async ({ page }) => {
  test.setTimeout(90_000);
  const errors = trackErrors(page);

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/');

  await page.getByRole('button', { name: 'Find duplicates' }).click();

  // The scan is browser-capable, so the desktop-only line must never appear.
  await expect(page.getByText('Duplicate scan needs the desktop app.')).toHaveCount(0);

  const duplicateDialog = page.getByRole('dialog', { name: /Duplicate papers found/ });
  await expect(duplicateDialog.or(page.getByText('No duplicates found.'))).toBeVisible();
  console.log('flow7: the browser scan either opened a dialog or reported none');

  await shoot(page, 'duplicates.png');
  await scanOddities(page, 'flow7');

  expect(errors, errors.join('\n')).toEqual([]);
});

test('flow 8: export dialog scopes, count, format, Escape', async ({ page }) => {
  test.setTimeout(90_000);
  const errors = trackErrors(page);

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/');

  const rows = page.locator('tbody tr.library-row');
  await expect(rows).toHaveCount(6);

  await page.getByRole('button', { name: 'Export', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Export references' });
  await expect(dialog).toBeVisible();

  for (const label of ['Whole library', 'Selection', 'Cited from notes']) {
    await expect(dialog.getByText(label, { exact: true })).toBeVisible();
  }

  const count = dialog.locator('.export-dialog__count');
  await expect(count).toContainText('6 of 6 sources');

  const formatGroup = dialog.locator('.export-dialog__group').nth(1);
  const selectedFormat = async (): Promise<string> =>
    formatGroup
      .locator('input:checked')
      .evaluate((input) => input.closest('label')?.textContent ?? '');
  const before = await selectedFormat();
  expect(before).toContain('.txt');

  await formatGroup.getByText('BibTeX', { exact: true }).click();
  const after = await selectedFormat();
  expect(after).toContain('.bib');
  expect(after).not.toBe(before);
  await expect(count).toContainText('BibTeX');
  console.log(`flow8: format extension hint changed from "${before.trim()}" to "${after.trim()}"`);

  await shoot(page, 'export-dialog.png');
  await scanOddities(page, 'flow8');

  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  console.log('flow8: Escape closed the export dialog');

  expect(errors, errors.join('\n')).toEqual([]);
});
