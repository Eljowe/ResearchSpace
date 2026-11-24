import { expect, test, type Page } from '@playwright/test';

/**
 * Usability pass B: eight end-to-end journeys in browser mode, with the
 * programmatic oddities collected next to each screenshot.
 *
 * The app source is not touched here. A failure is a finding, not a reason to
 * edit the screen under test.
 */

const SHOT_DIR = '.hallmark/usability';

const SAMPLE_TITLE = 'Sparse Routing in Transformer Language Models: An Empirical Study';
const SECOND_TITLE = 'Attention Is All You Need';
const MISSING_PDF_MESSAGE =
  "Stored PDFs open only in the desktop app. This browser preview cannot show the paper's file.";

interface Oddity {
  element: string;
  text: string;
  detail: string;
}

interface OddityReport {
  state: string;
  viewport: string;
  overflow: Oddity[];
  overflowTotal: number;
  zeroHeightText: Oddity[];
  zeroHeightTotal: number;
  smallButtons: Oddity[];
  smallButtonTotal: number;
}

/** Every page error and console.error fails the test unless it is reported. */
function trackErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(`pageerror: ${error.message}`));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(`console.error: ${message.text()}`);
  });
  return errors;
}

async function capture(page: Page, name: string): Promise<void> {
  await page.screenshot({ path: `${SHOT_DIR}/${name}`, animations: 'disabled' });
}

/**
 * Visible text containers that scroll horizontally, text-bearing boxes with no
 * height, and visible buttons under 24x24. Reported, never asserted.
 */
async function collectOddities(page: Page, state: string): Promise<OddityReport> {
  const viewport = page.viewportSize();
  const collected = await page.evaluate(() => {
    const CAP = 25;

    const compact = (value: string): string => value.replace(/\s+/g, ' ').trim().slice(0, 90);

    const nameOf = (element: Element): string => {
      const tag = element.tagName.toLowerCase();
      const id = element.id.length > 0 ? `#${element.id}` : '';
      const classes =
        element.classList.length > 0
          ? `.${Array.from(element.classList).slice(0, 4).join('.')}`
          : '';
      return `${tag}${id}${classes}`;
    };

    /** `checkVisibility` follows hidden ancestors; `.sr-only` still clips text. */
    const checkVisibility = (element: Element): boolean => {
      const candidate = element as Element & {
        checkVisibility?: (options?: {
          checkOpacity?: boolean;
          checkVisibilityCSS?: boolean;
        }) => boolean;
      };
      if (typeof candidate.checkVisibility === 'function') {
        return candidate.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
      }
      const style = getComputedStyle(element);
      return (
        style.display !== 'none' &&
        style.visibility !== 'hidden' &&
        style.visibility !== 'collapse' &&
        Number.parseFloat(style.opacity) !== 0
      );
    };

    const isRendered = (element: Element): boolean => {
      if (!checkVisibility(element)) return false;
      const rect = element.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };

    const hasDirectText = (element: Element): boolean =>
      Array.from(element.childNodes).some(
        (node) => node.nodeType === Node.TEXT_NODE && (node.textContent ?? '').trim().length > 0,
      );

    /** A text container, not a form control whose padding makes scrollWidth differ. */
    const isTextContainer = (element: Element): boolean =>
      !['BUTTON', 'A', 'INPUT', 'SELECT', 'TEXTAREA', 'OPTION', 'LABEL'].includes(
        element.tagName,
      ) && element.closest('.sr-only') === null;

    const all = Array.from(document.querySelectorAll<HTMLElement>('body *'));

    const overflowAll = all.filter((element) => {
      if (!isRendered(element) || !hasDirectText(element) || !isTextContainer(element)) {
        return false;
      }
      return element.scrollWidth > element.clientWidth + 1;
    });

    const zeroHeightAll = all.filter((element) => {
      if (!checkVisibility(element) || !hasDirectText(element)) return false;
      if (element.tagName === 'OPTION' || element.closest('.sr-only') !== null) return false;
      return element.getBoundingClientRect().height === 0;
    });

    const smallButtonAll = Array.from(
      document.querySelectorAll<HTMLElement>(
        'button, [role="button"], input[type="button"], input[type="submit"]',
      ),
    ).filter((element) => {
      if (!isRendered(element)) return false;
      const rect = element.getBoundingClientRect();
      return rect.width < 24 || rect.height < 24;
    });

    const toOddity = (element: HTMLElement): Oddity => {
      const rect = element.getBoundingClientRect();
      return {
        element: nameOf(element),
        text: compact(
          element.getAttribute('aria-label') ??
            element.textContent ??
            element.getAttribute('value') ??
            '',
        ),
        detail: `box ${Math.round(rect.width)}x${Math.round(rect.height)}, scroll ${element.scrollWidth}x${element.scrollHeight}, client ${element.clientWidth}x${element.clientHeight}`,
      };
    };

    return {
      overflow: overflowAll.slice(0, CAP).map(toOddity),
      overflowTotal: overflowAll.length,
      zeroHeightText: zeroHeightAll.slice(0, CAP).map(toOddity),
      zeroHeightTotal: zeroHeightAll.length,
      smallButtons: smallButtonAll.slice(0, CAP).map(toOddity),
      smallButtonTotal: smallButtonAll.length,
    };
  });

  return {
    state,
    viewport: `${viewport?.width ?? 0}x${viewport?.height ?? 0}`,
    ...collected,
  };
}

function logOddities(flow: string, reports: readonly OddityReport[]): void {
  console.log(`USABILITY-ODDITIES ${JSON.stringify({ flow, reports })}`);
}

function logFindings(flow: string, findings: Record<string, unknown>): void {
  console.log(`USABILITY-FINDINGS ${JSON.stringify({ flow, ...findings })}`);
}

async function horizontalOverflow(page: Page): Promise<number> {
  return page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
}

function notesToggle(page: Page) {
  return page.locator('.reader__toolbar').getByRole('button', { name: 'Notes', exact: true });
}

test('reader chooser at 1440 and 1100', async ({ page }) => {
  test.setTimeout(90_000);

  const errors = trackErrors(page);
  const reports: OddityReport[] = [];

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/#/reader');

  await expect(page.getByRole('heading', { name: 'Open a paper' })).toBeVisible();
  await expect(page.getByRole('list', { name: 'Papers' })).toBeVisible();
  await expect(page.locator('.reader-select__row').first()).toBeVisible();
  await expect(page.locator('.doc__title')).toHaveCount(0);
  await expect(page.locator('.reader-brief')).toHaveCount(0);

  await capture(page, 'reader-chooser-1440.png');
  reports.push(await collectOddities(page, 'chooser-1440'));

  await page.setViewportSize({ width: 1100, height: 800 });
  await expect(page.getByRole('heading', { name: 'Open a paper' })).toBeVisible();

  expect(
    await horizontalOverflow(page),
    'reader chooser overflows horizontally at 1100',
  ).toBeLessThanOrEqual(1);

  await capture(page, 'reader-chooser-1100.png');
  reports.push(await collectOddities(page, 'chooser-1100'));

  logOddities('reader-chooser', reports);
  expect(errors, `page errors: ${errors.join(' | ')}`).toEqual([]);
});

test('reader stub paper claims, rail, brief and notes margin', async ({ page }) => {
  test.setTimeout(90_000);

  const errors = trackErrors(page);
  const reports: OddityReport[] = [];

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/#/reader/src-001');

  await expect(page.locator('.reader-doc .doc__title')).toHaveText(SAMPLE_TITLE, {
    timeout: 20_000,
  });
  await expect(page.locator('.reader-rail')).toBeVisible();
  await expect(page.locator('.reader-rail nav[aria-label="Document sections"]')).toBeVisible();
  await expect(page.locator('.reader-rail .section-item').first()).toBeVisible();
  await expect(page.locator('.reader-brief')).toBeVisible();

  const claims = page.locator('.reader-brief .claim');
  await expect(claims.first()).toBeVisible();
  expect(await claims.count(), 'the stub brief has no claims').toBeGreaterThan(0);

  // Move the selection away first, then click the first claim as the brief asks.
  if ((await claims.count()) > 1) {
    await claims.nth(1).click();
    await expect(claims.nth(1)).toHaveAttribute('aria-pressed', 'true');
  }
  await claims.first().click();
  await expect(claims.first()).toHaveAttribute('aria-pressed', 'true');

  const highlighted = page.locator('.reader-doc [data-claim-highlight="true"]');
  await expect(highlighted).toHaveCount(1);
  await expect(highlighted).toBeVisible();
  await expect
    .poll(
      async () =>
        highlighted.evaluate((element) => {
          const scroll = element.closest('.reader-doc__scroll');
          if (!(scroll instanceof HTMLElement)) return false;
          const rect = element.getBoundingClientRect();
          const container = scroll.getBoundingClientRect();
          return rect.bottom > container.top && rect.top < container.bottom;
        }),
      { timeout: 5_000 },
    )
    .toBe(true);

  const generate = page.locator('.brief-empty').getByRole('button', { name: 'Generate brief' });
  await expect(generate).toBeDisabled();
  const generateTitle = await generate.getAttribute('title');
  const generateCopy = await page.locator('.brief-empty .field__hint').textContent();
  logFindings('reader-stub', {
    generateDisabled: await generate.isDisabled(),
    generateTitle,
    generateCopy,
  });

  await notesToggle(page).click();
  await expect(notesToggle(page)).toHaveAttribute('aria-expanded', 'true');
  await expect(page.locator('#reader-notes')).toBeVisible();

  await capture(page, 'reader-stub.png');
  reports.push(await collectOddities(page, 'stub-with-notes'));

  logOddities('reader-stub', reports);
  expect(errors, `page errors: ${errors.join(' | ')}`).toEqual([]);
});

test('reader routed paper without a stored PDF is honest', async ({ page }) => {
  test.setTimeout(90_000);

  const errors = trackErrors(page);
  const reports: OddityReport[] = [];

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/#/reader/src-002');

  await expect(page.locator('.reader__title')).toHaveText(SECOND_TITLE, { timeout: 20_000 });
  await expect(page.locator('.reader-doc .reader-error__code')).toHaveText('E_NOT_FOUND', {
    timeout: 20_000,
  });
  await expect(page.locator('.reader-doc').getByText(MISSING_PDF_MESSAGE)).toBeVisible();
  await expect(page.locator('.reader-doc .doc__title')).toHaveCount(0);
  await expect(page.getByText('This paper is not in the library.')).toHaveCount(0);

  await capture(page, 'reader-missing.png');
  reports.push(await collectOddities(page, 'missing-pdf'));

  logOddities('reader-missing', reports);
  expect(errors, `page errors: ${errors.join(' | ')}`).toEqual([]);
});

test('notes: create, save, cite, preview', async ({ page }) => {
  test.setTimeout(90_000);

  const errors = trackErrors(page);
  const reports: OddityReport[] = [];

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/#/notes');

  const editor = page.getByRole('region', { name: 'Note editor' });
  await expect(editor).toBeVisible();
  await page.getByRole('button', { name: 'New', exact: true }).click();

  const title = editor.getByRole('textbox', { name: 'Note title' });
  const body = editor.getByRole('textbox', { name: 'Note body, Markdown' });
  await title.fill('Usability note');
  await body.fill('# Usability note\n\nThe sparse router keeps expert utilisation stable.');

  const saveState = editor.locator('.notes__save-state');
  await expect(saveState).toHaveText('Unsaved changes');
  await expect(saveState).toHaveText(/^Saved(?: |$)/, { timeout: 10_000 });

  const cite = editor.getByRole('button', { name: 'Cite', exact: true });
  await expect(cite).toBeEnabled({ timeout: 10_000 });
  await cite.click();

  const picker = page.getByRole('dialog', { name: 'Insert a citation' });
  await expect(picker).toBeVisible();
  await picker.getByRole('option').first().click();

  await expect(body).toHaveValue(/\[@[^\]]+\]/);
  await expect(saveState).toHaveText(/^Saved(?: |$)/, { timeout: 10_000 });

  await capture(page, 'notes-1440.png');
  reports.push(await collectOddities(page, 'note-write'));

  await editor.getByRole('button', { name: 'Preview', exact: true }).click();
  const preview = editor.getByRole('region', { name: 'Markdown preview' });
  await expect(preview).toBeVisible();
  await expect(preview.getByRole('heading', { level: 1, name: 'Usability note' })).toBeVisible();
  await expect(preview).toContainText('sparse router keeps expert utilisation stable');
  const citationChip = preview.locator('.citation-chip');
  await expect(citationChip).toHaveCount(1);
  await expect(citationChip).toHaveText('okafor2024sparse');

  await capture(page, 'note-preview.png');
  reports.push(await collectOddities(page, 'note-preview'));

  logOddities('notes', reports);
  expect(errors, `page errors: ${errors.join(' | ')}`).toEqual([]);
});

test('board: add menu, picker, text card, remove confirm and open paper', async ({ page }) => {
  test.setTimeout(90_000);

  const errors = trackErrors(page);
  const reports: OddityReport[] = [];

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/#/board');

  await expect(page.locator('.board-flow')).toBeVisible();
  await expect(page.locator('.react-flow__node[data-id="board-src-001"]')).toBeVisible();

  const add = page.getByRole('button', { name: 'Add', exact: true });
  await add.click();

  const addMenu = page.getByRole('group', { name: 'Add a card' });
  await expect(addMenu).toBeVisible();
  await addMenu.getByRole('button', { name: /^Paper/ }).click();

  await expect(page.getByRole('group', { name: 'Add a paper' })).toBeVisible();
  await expect(page.getByRole('listbox', { name: 'Library papers' })).toBeVisible();

  await capture(page, 'board-picker.png');
  reports.push(await collectOddities(page, 'paper-picker'));

  await page.keyboard.press('Escape');
  await add.click();
  await expect(addMenu).toBeVisible();
  await addMenu.getByRole('button', { name: /^Text/ }).click();

  const textInput = page.locator('.board-text__input');
  await expect(textInput.first()).toBeVisible();
  const textNode = page.locator('.react-flow__node').filter({ has: textInput.first() });
  await textNode.locator('.board-node__remove').click();

  const confirm = textNode.getByRole('group', { name: /^Remove Text/ });
  await expect(confirm).toBeVisible();
  await expect(confirm.getByText('Remove this card?')).toBeVisible();

  await capture(page, 'board-confirm.png');
  reports.push(await collectOddities(page, 'remove-confirm'));

  await confirm.getByRole('button', { name: 'Cancel', exact: true }).click();

  const paper = page.locator('.react-flow__node[data-id="board-src-001"]');
  await expect(paper).toBeVisible();
  await paper.locator('.board-node__open').click();

  await expect(page).toHaveURL(/#\/reader\/src-001$/, { timeout: 20_000 });
  await expect(page.locator('.reader__title')).toHaveText(SAMPLE_TITLE, { timeout: 20_000 });
  await expect(page.locator('.reader-doc .doc__title')).toHaveText(SAMPLE_TITLE);

  await page.setViewportSize({ width: 1100, height: 800 });
  await page.goto('/#/board');
  await expect(page.locator('.board-flow')).toBeVisible();

  expect(
    await horizontalOverflow(page),
    'board overflows horizontally at 1100',
  ).toBeLessThanOrEqual(1);

  await capture(page, 'board-1100.png');
  reports.push(await collectOddities(page, 'board-1100'));

  logOddities('board', reports);
  expect(errors, `page errors: ${errors.join(' | ')}`).toEqual([]);
});

test('search sparse opens the reader', async ({ page }) => {
  test.setTimeout(90_000);

  const errors = trackErrors(page);
  const reports: OddityReport[] = [];

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/#/search');

  const input = page.getByRole('textbox', { name: 'Search papers and notes' });
  await input.fill('sparse');
  await input.press('Enter');

  await expect(page).toHaveURL(/q=sparse/, { timeout: 10_000 });
  const hit = page
    .locator('.search-result')
    .filter({ hasText: 'Sparse Routing in Transformer Language Models' })
    .first();
  await expect(hit).toBeVisible({ timeout: 10_000 });

  await capture(page, 'search-1440.png');
  reports.push(await collectOddities(page, 'search-results'));

  await hit.click();
  await expect(page).toHaveURL(/#\/reader\/src-001$/, { timeout: 20_000 });
  await expect(page.locator('.reader-doc .doc__title')).toHaveText(SAMPLE_TITLE, {
    timeout: 20_000,
  });

  logOddities('search', reports);
  expect(errors, `page errors: ${errors.join(' | ')}`).toEqual([]);
});

test('settings: mock provider, theme, bogus key', async ({ page }) => {
  test.setTimeout(90_000);

  const errors = trackErrors(page);
  const reports: OddityReport[] = [];

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/#/settings');

  // SETTINGS-IA: the page title is now `Settings` over the section tab strip;
  // Providers is the default panel, so its radiogroup follows this heading.
  await expect(page.getByRole('heading', { name: 'Settings' })).toBeVisible();
  await expect(page.getByRole('radiogroup', { name: 'LLM provider' })).toBeVisible();

  await capture(page, 'settings-1440.png');
  reports.push(await collectOddities(page, 'settings'));

  const providerCard = page.locator('section[aria-labelledby="provider-heading"]');
  await providerCard.getByRole('radio', { name: /Mock \(offline fixtures\)/ }).click();
  await providerCard.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(providerCard.getByText('Saved', { exact: true })).toBeVisible();

  const html = page.locator('html');
  const initialTheme = (await html.getAttribute('data-theme')) ?? 'light';
  const themeToggle = page.locator('.rail__bottom').getByRole('button');
  await themeToggle.click();
  await expect(html).toHaveAttribute('data-theme', initialTheme === 'dark' ? 'light' : 'dark');
  await themeToggle.click();
  await expect(html).toHaveAttribute('data-theme', initialTheme);

  await providerCard.getByRole('radio', { name: /^OpenAI/ }).click();
  const keySection = page.locator('section[aria-labelledby="key-heading"]');
  await expect(keySection).toBeVisible();

  const keyInput = keySection.getByLabel('OpenAI API key');
  await keyInput.fill('sk-bogus-usability-test');
  await keySection.getByRole('button', { name: 'Save key', exact: true }).click();

  // A well-shaped key is stored, and the copy says when it will be checked.
  await expect(keySection.getByText('Key saved. It is checked on your first brief.')).toBeVisible();
  await expect(keySection.getByText('Key saved - ends test')).toBeVisible();

  // A key that is obviously too short is rejected with a visible message.
  await keyInput.fill('sk-short');
  await keySection.getByRole('button', { name: 'Save key', exact: true }).click();
  const keyAlert = keySection.getByRole('alert');
  await expect(keyAlert).toContainText('at least 20');
  await expect(keySection.getByText('Key saved. It is checked on your first brief.')).toHaveCount(
    0,
  );

  logFindings('settings-key', {
    keyNotice: await keyAlert.innerText(),
  });

  logOddities('settings', reports);
  expect(errors, `page errors: ${errors.join(' | ')}`).toEqual([]);
});

test('projects: create, rename, archive, restore', async ({ page }) => {
  test.setTimeout(90_000);

  const errors = trackErrors(page);
  const reports: OddityReport[] = [];

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/#/');

  await expect(page.locator('tbody tr.library-row').first()).toBeVisible();
  const chip = page.getByRole('button', { name: /^Project:/ });

  await chip.click();
  await page.getByRole('button', { name: 'New project…' }).click();
  const createForm = page.getByRole('form', { name: 'New project' });
  await createForm.getByRole('textbox', { name: 'New project' }).fill('Usability project');
  await createForm.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Project: Usability project' })).toBeVisible();

  await page.getByRole('button', { name: 'Project: Usability project' }).click();
  const menu = page.getByRole('dialog', { name: 'Project menu' });
  await menu.getByRole('button', { name: 'Rename', exact: true }).click();
  const renameForm = page.getByRole('form', { name: 'Rename Usability project' });
  await renameForm.getByRole('textbox', { name: 'Rename project' }).fill('Usability renamed');
  await renameForm.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Project: Usability renamed' })).toBeVisible();

  // Rename leaves the switcher open; archive from the same menu.
  await menu.getByRole('button', { name: 'Archive', exact: true }).click();
  const archiveGroup = menu.getByRole('group', { name: 'Archive Usability renamed' });
  await expect(archiveGroup).toBeVisible();
  await archiveGroup.getByRole('button', { name: 'Archive', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Project: All projects' })).toBeVisible();
  await menu.press('Escape');

  const rail = page.getByRole('region', { name: 'Project' });
  const archived = rail.locator('details.project-list__archived');
  await expect(archived).toBeVisible();
  await archived.locator('summary').click();
  await expect(archived.getByRole('button', { name: 'Restore Usability renamed' })).toBeVisible();
  await expect(rail.getByRole('button', { name: 'Usability renamed', exact: true })).toHaveCount(0);

  await archived.getByRole('button', { name: 'Restore Usability renamed' }).click();
  await expect(rail.locator('details.project-list__archived')).toHaveCount(0);
  await expect(rail.getByRole('button', { name: 'Usability renamed', exact: true })).toHaveCount(1);

  await capture(page, 'projects.png');
  reports.push(await collectOddities(page, 'projects'));

  logOddities('projects', reports);
  expect(errors, `page errors: ${errors.join(' | ')}`).toEqual([]);
});
