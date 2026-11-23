import { expect, test, type Page } from '@playwright/test';

// The first navigation transforms the lazy reader chunk (including pdf.js) on a
// cold Vite server; allow more than the default 30 s on this machine.
test.describe.configure({ timeout: 90_000 });

/**
 * Reader layout guard (TASKS responsive-layout).
 *
 * The reader used to clip its document pane and hide the Brief toggle below
 * 900 px, which left the brief unreachable on a small window. These specs drive
 * the real component tree against the mocked IPC at every supported shell
 * width and assert what the earlier bug broke: every pane and toolbar control
 * stays inside the window, the document keeps its floor, the page never scrolls
 * sideways, and all three pane toggles exist and work at every width.
 *
 * The floors and mode boundaries are the numbers in
 * `src/features/reader/paneLayout.ts` (`documentMinWidth`) and
 * `src/lib/layout/breakpoints.ts`; Playwright cannot import TS app modules, so
 * the table restates them on purpose and a change to one without the other
 * fails here.
 */

const READER_URL = '/#/reader/src-001';
const SHOT_DIR = '.hallmark/reader';

/** The two localStorage keys the persistence tests deliberately change. */
const PANE_STORAGE_KEY = 'researchSpace.reader.panes.v1';
const NOTES_OPEN_KEY = 'researchSpace.reader.notesOpen';

/**
 * Widths the document must keep, by shell mode:
 * `documentMinWidth` returns 300 for `tight`, 320 for `narrow`, 420 otherwise.
 */
const VIEWPORTS: readonly {
  width: number;
  height: number;
  shell: 'tight' | 'narrow' | 'compact' | 'full';
  docFloor: number;
}[] = [
  { width: 640, height: 480, shell: 'tight', docFloor: 300 },
  { width: 720, height: 720, shell: 'narrow', docFloor: 320 },
  { width: 800, height: 900, shell: 'narrow', docFloor: 320 },
  { width: 900, height: 700, shell: 'compact', docFloor: 420 },
  { width: 960, height: 1040, shell: 'compact', docFloor: 420 },
  { width: 1024, height: 768, shell: 'compact', docFloor: 420 },
  { width: 1100, height: 700, shell: 'full', docFloor: 420 },
  { width: 1440, height: 900, shell: 'full', docFloor: 420 },
  { width: 1920, height: 1080, shell: 'full', docFloor: 420 },
];

const TOGGLES: readonly { name: 'Sections' | 'Brief' | 'Notes'; pane: string }[] = [
  { name: 'Sections', pane: '#reader-rail' },
  { name: 'Brief', pane: '#reader-brief' },
  { name: 'Notes', pane: '#reader-notes' },
];

interface BoxMetric {
  label: string;
  visible: boolean;
  left: number;
  right: number;
  clientWidth: number;
}

interface MeasuredLayout {
  innerWidth: number;
  metrics: BoxMetric[];
}

/** Collect uncaught page errors and console errors; each test asserts it stayed empty. */
function trackErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(`pageerror: ${error.message}`));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(`console.error: ${message.text()}`);
  });
  return errors;
}

/** Two animation frames: long enough for the ResizeObserver pane fit to settle. */
async function settleLayout(page: Page): Promise<void> {
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      }),
  );
}

/** Navigate at a size and wait for the shell, then the stub article. */
async function openReader(page: Page, width: number, height: number): Promise<void> {
  await page.setViewportSize({ width, height });
  await page.goto(READER_URL);
  await expect(page.locator('html')).toHaveAttribute('data-app-ready', 'true');
  await expect(page.locator('.reader-doc .doc__title')).toBeVisible();
  await settleLayout(page);
}

function toolbarButton(page: Page, name: string) {
  return page.locator('.reader__toolbar').getByRole('button', { name, exact: true });
}

function annotationsToggle(page: Page) {
  return toolbarButton(page, 'Annotations');
}

/** The panel bounds plus every visible toolbar button, in one round trip. */
async function measureLayout(
  page: Page,
  extraSelectors: readonly string[],
): Promise<MeasuredLayout> {
  return page.evaluate((selectors) => {
    const isRendered = (element: HTMLElement): boolean => {
      if (element.getClientRects().length === 0) return false;
      const style = getComputedStyle(element);
      return style.display !== 'none' && style.visibility !== 'hidden';
    };

    const metrics: BoxMetric[] = [];

    const add = (label: string, element: HTMLElement): void => {
      const rect = element.getBoundingClientRect();
      metrics.push({
        label,
        visible: isRendered(element),
        left: rect.left,
        right: rect.right,
        clientWidth: element.clientWidth,
      });
    };

    const named = [
      '.reader__toolbar',
      '#reader-rail',
      '#reader-brief',
      '.reader-doc',
      ...selectors,
    ];
    for (const selector of named) {
      const element = document.querySelector<HTMLElement>(selector);
      if (element !== null) add(selector, element);
    }

    for (const button of document.querySelectorAll<HTMLElement>(
      '.reader__toolbar button, .pdf-toolbar button',
    )) {
      if (!isRendered(button)) continue;
      const text = (button.getAttribute('aria-label') ?? button.textContent ?? '')
        .replace(/\s+/g, ' ')
        .trim();
      add(`button:${text}`, button);
    }

    return { innerWidth: window.innerWidth, metrics };
  }, extraSelectors);
}

/** Bounds and content box of everything the reader drew, plus the page overflow. */
async function expectInsideWindow(page: Page, where: string): Promise<number> {
  const { innerWidth, metrics } = await measureLayout(page, [
    '#reader-notes',
    '.reader-annotations',
  ]);

  for (const metric of metrics) {
    // A pane the user closed, or one that only exists while open, carries no
    // box; its absence is the point, not a failure.
    if (!metric.visible) continue;
    expect(metric.clientWidth, `${metric.label} has no content box (${where})`).toBeGreaterThan(0);
    expect(metric.left, `${metric.label} is clipped on the left (${where})`).toBeGreaterThanOrEqual(
      -1,
    );
    expect(metric.right, `${metric.label} is clipped on the right (${where})`).toBeLessThanOrEqual(
      innerWidth + 1,
    );
  }

  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow, `the page scrolls sideways at ${where}`).toBeLessThanOrEqual(1);

  return innerWidth;
}

/** The annotated pane toggles, each driven through a full off/on cycle. */
async function expectTogglesWork(page: Page, where: string): Promise<void> {
  for (const { name, pane } of TOGGLES) {
    const button = toolbarButton(page, name);
    const subject = page.locator(pane);

    await expect(button, `the ${name} toggle is missing at ${where}`).toBeVisible();
    await expect(button, `the ${name} toggle is disabled at ${where}`).toBeEnabled();

    const before = await button.getAttribute('aria-expanded');
    expect(before, `the ${name} toggle has no aria-expanded at ${where}`).not.toBeNull();
    const opened = before === 'true';

    await button.click();
    await expect(button).toHaveAttribute('aria-expanded', opened ? 'false' : 'true');
    if (opened) {
      await expect(subject, `the ${name} pane stayed visible after closing it`).toBeHidden();
    } else {
      await expect(subject, `the ${name} pane did not appear after opening it`).toBeVisible();
    }

    // Put the pane back exactly as it was, so the next toggle starts clean and
    // this test leaves no half-open layout.
    await button.click();
    await expect(button).toHaveAttribute('aria-expanded', opened ? 'true' : 'false');
    if (opened) {
      await expect(subject, `the ${name} pane did not come back`).toBeVisible();
    } else {
      await expect(subject, `the ${name} pane did not close again`).toBeHidden();
    }
  }
}

async function clearReaderStorage(page: Page): Promise<void> {
  await page.evaluate(
    ([panes, notes]) => {
      window.localStorage.removeItem(panes);
      window.localStorage.removeItem(notes);
    },
    [PANE_STORAGE_KEY, NOTES_OPEN_KEY] as const,
  );
}

for (const { width, height, shell, docFloor } of VIEWPORTS) {
  test(`reader stays inside the window at ${width}x${height}`, async ({ page }) => {
    const errors = trackErrors(page);
    const where = `${width}x${height} (${shell})`;

    await openReader(page, width, height);
    await expect(page.locator('html')).toHaveAttribute('data-shell', shell);

    // The glyph modes keep the annotations inspector in a flyout; open it so
    // the flyout itself is measured rather than skipped as absent.
    if (shell !== 'full') {
      await annotationsToggle(page).click();
      await expect(page.locator('#reader-annotations')).toBeVisible();
      await settleLayout(page);

      // The colour filters used to crush to a few pixels in a narrow flyout.
      const filters = page
        .locator('#reader-annotations')
        .getByRole('group', { name: 'Filter annotations by colour' })
        .getByRole('button');
      const filterCount = await filters.count();
      expect(filterCount, `annotation filters are missing at ${where}`).toBeGreaterThan(0);
      for (let index = 0; index < filterCount; index += 1) {
        const box = await filters.nth(index).boundingBox();
        expect(box, `annotation filter ${index} has no box at ${where}`).not.toBeNull();
        expect(
          box?.width ?? 0,
          `annotation filter ${index} is crushed at ${where}`,
        ).toBeGreaterThanOrEqual(24);
      }
    }

    await expectInsideWindow(page, where);

    const docBox = await page.locator('.reader-doc').boundingBox();
    expect(docBox, `the document pane has no box at ${where}`).not.toBeNull();
    expect(
      docBox?.width ?? 0,
      `the document is under its ${docFloor}px floor at ${where}`,
    ).toBeGreaterThanOrEqual(docFloor);

    await expectTogglesWork(page, where);

    if (shell !== 'full') {
      await annotationsToggle(page).click();
      await expect(page.locator('#reader-annotations')).toHaveCount(0);
    }

    // The flyout's own frame must also leave the page un-scrolled.
    expect(errors, `page errors at ${where}: ${errors.join(' | ')}`).toEqual([]);
  });
}

test('the section rail stays collapsed across a reload', async ({ page }) => {
  const errors = trackErrors(page);

  await openReader(page, 900, 700);
  const sections = toolbarButton(page, 'Sections');
  const rail = page.locator('#reader-rail');

  await expect(sections).toHaveAttribute('aria-expanded', 'true');
  await expect(rail).toBeVisible();

  await sections.click();
  await expect(sections).toHaveAttribute('aria-expanded', 'false');
  await expect(rail).toBeHidden();

  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-app-ready', 'true');
  await expect(page.locator('.reader-doc .doc__title')).toBeVisible();
  await expect(sections).toHaveAttribute('aria-expanded', 'false');
  await expect(rail).toBeHidden();

  await sections.click();
  await expect(sections).toHaveAttribute('aria-expanded', 'true');
  await expect(rail).toBeVisible();

  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-app-ready', 'true');
  await expect(page.locator('.reader-doc .doc__title')).toBeVisible();
  await expect(sections).toHaveAttribute('aria-expanded', 'true');
  await expect(rail).toBeVisible();

  await clearReaderStorage(page);
  expect(errors, `page errors: ${errors.join(' | ')}`).toEqual([]);
});

test('the notes margin width survives a reload and its handle follows the pane', async ({
  page,
}) => {
  const errors = trackErrors(page);

  await openReader(page, 1440, 900);
  const notes = toolbarButton(page, 'Notes');
  const panel = page.locator('#reader-notes');
  const handle = page.getByRole('separator', { name: 'Resize notes margin' });

  // Closed: the panel and its separator are both absent.
  await expect(notes).toHaveAttribute('aria-expanded', 'false');
  await expect(panel).toHaveCount(0);
  await expect(handle).toHaveCount(0);

  await notes.click();
  await expect(notes).toHaveAttribute('aria-expanded', 'true');
  await expect(panel).toBeVisible();
  await expect(handle).toBeVisible();

  await handle.focus();
  for (let press = 0; press < 3; press += 1) await page.keyboard.press('ArrowLeft');
  await settleLayout(page);

  const before = await panel.boundingBox();
  expect(before, 'the notes margin has no box').not.toBeNull();
  const beforeWidth = before?.width ?? 0;
  expect(beforeWidth, 'the notes resize did not grow the margin').toBeGreaterThan(300);

  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-app-ready', 'true');
  await expect(page.locator('.reader-doc .doc__title')).toBeVisible();

  // The margin remembers it was open; reopen only if this pass started closed.
  if ((await notes.getAttribute('aria-expanded')) !== 'true') await notes.click();
  await expect(panel).toBeVisible();
  await settleLayout(page);

  const after = await panel.boundingBox();
  expect(after, 'the notes margin vanished after the reload').not.toBeNull();
  expect(
    Math.abs((after?.width ?? 0) - beforeWidth),
    `the notes width changed across the reload (${beforeWidth} -> ${after?.width ?? 0})`,
  ).toBeLessThanOrEqual(2);

  await notes.click();
  await expect(notes).toHaveAttribute('aria-expanded', 'false');
  await expect(panel).toHaveCount(0);
  await expect(handle).toHaveCount(0);

  await clearReaderStorage(page);
  expect(errors, `page errors: ${errors.join(' | ')}`).toEqual([]);
});

test('the brief starts closed and floats over the document at 800x900', async ({ page }) => {
  const errors = trackErrors(page);

  await openReader(page, 800, 900);
  await expect(page.locator('html')).toHaveAttribute('data-shell', 'narrow');

  const brief = toolbarButton(page, 'Brief');
  const pane = page.locator('#reader-brief');
  const doc = page.locator('.reader-doc');

  // Below the overlay breakpoint the brief covers the document, so a fresh
  // small-window load presents the paper and leaves the overlay to the toggle.
  await expect(brief).toHaveAttribute('aria-expanded', 'false');
  await expect(pane).toBeHidden();
  await settleLayout(page);

  const closed = await doc.boundingBox();
  expect(closed, 'the document pane has no box').not.toBeNull();

  await brief.click();
  await expect(brief).toHaveAttribute('aria-expanded', 'true');
  await expect(pane).toBeVisible();
  await settleLayout(page);

  const open = await doc.boundingBox();
  expect(open, 'the document pane vanished under the brief').not.toBeNull();
  expect(
    Math.abs((open?.width ?? 0) - (closed?.width ?? 0)),
    'the floating brief stole width from the document',
  ).toBeLessThanOrEqual(1);
  expect(open?.width ?? 0, 'the document fell under its narrow-mode floor').toBeGreaterThanOrEqual(
    320,
  );

  await brief.click();
  await expect(brief).toHaveAttribute('aria-expanded', 'false');
  await expect(pane).toBeHidden();

  await clearReaderStorage(page);
  expect(errors, `page errors: ${errors.join(' | ')}`).toEqual([]);
});

test('the document toolbar keeps one row at 1440x900', async ({ page }) => {
  const errors = trackErrors(page);

  await openReader(page, 1440, 900);
  await settleLayout(page);

  // Every direct child - page indicator, zoom group, fit group, spacer, Find,
  // the status line and Open PDF - shares one row. The status used to be able to
  // shrink only after the wrap decision, so `Open PDF` alone fell to row two.
  const items = page.locator('.pdf-toolbar > *');
  const count = await items.count();
  expect(count, 'the document toolbar did not render').toBeGreaterThan(1);

  const centres: number[] = [];
  for (let index = 0; index < count; index += 1) {
    const box = await items.nth(index).boundingBox();
    if (box === null) continue;
    centres.push(box.y + box.height / 2);
  }
  const spread = Math.max(...centres) - Math.min(...centres);
  expect(spread, 'the document toolbar wrapped onto a second row').toBeLessThanOrEqual(2);

  // The status stays on the row and carries the text its ellipsis hides.
  const status = page.locator('.pdf-toolbar__status');
  await expect(status).toBeVisible();
  await expect(status).toHaveAttribute('title', 'Stub document — no PDF loaded');

  await clearReaderStorage(page);
  expect(errors, `page errors: ${errors.join(' | ')}`).toEqual([]);
});

test('the document toolbar keeps one row at 1280x800', async ({ page }) => {
  const errors = trackErrors(page);

  await openReader(page, 1280, 800);
  await settleLayout(page);

  // The same one-row rule as 1440, measured where it first broke: the 534 px
  // document pane and a toolbar that needed ~549 px. The gap is 5 px and the
  // page slot 48 px so every control, `Open PDF` and the status fit together.
  const items = page.locator('.pdf-toolbar > *');
  const count = await items.count();
  expect(count, 'the document toolbar did not render').toBeGreaterThan(1);

  const centres: number[] = [];
  for (let index = 0; index < count; index += 1) {
    const box = await items.nth(index).boundingBox();
    if (box === null) continue;
    centres.push(box.y + box.height / 2);
  }
  const spread = Math.max(...centres) - Math.min(...centres);
  expect(spread, 'the document toolbar wrapped onto a second row at 1280').toBeLessThanOrEqual(2);

  const status = page.locator('.pdf-toolbar__status');
  await expect(status).toBeVisible();
  await expect(status).toHaveAttribute('title', 'Stub document — no PDF loaded');

  await clearReaderStorage(page);
  expect(errors, `page errors: ${errors.join(' | ')}`).toEqual([]);
});

test('reader screenshots at the five reported sizes', async ({ page }) => {
  test.setTimeout(90_000);

  const shots: readonly { width: number; height: number; name: string }[] = [
    { width: 640, height: 480, name: 'reader-640x480.png' },
    { width: 900, height: 700, name: 'reader-900x700.png' },
    { width: 960, height: 1040, name: 'reader-960x1040.png' },
    { width: 1100, height: 700, name: 'reader-1100x700.png' },
    { width: 1440, height: 900, name: 'reader-1440x900.png' },
  ];

  for (const shot of shots) {
    await openReader(page, shot.width, shot.height);

    // A hash-only `goto` to the route already open is a same-document
    // navigation, so a flyout left open by the previous shot would survive
    // into this one. Reload to start every shot from a fresh document.
    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('data-app-ready', 'true');
    await expect(page.locator('.reader-doc .doc__title')).toBeVisible();
    await settleLayout(page);

    await page.evaluate(async () => {
      await document.fonts.ready;
    });
    await page.screenshot({ path: `${SHOT_DIR}/${shot.name}`, animations: 'disabled' });

    // The notes margin is the other resizable pane; the wide sizes are where it
    // shares the window with the document, so shoot it there as evidence that
    // it has room to grow (and to see what the fit does to the brief).
    const notes = toolbarButton(page, 'Notes');
    if (shot.width >= 1100) {
      if ((await notes.getAttribute('aria-expanded')) !== 'true') await notes.click();
      await expect(page.locator('#reader-notes')).toBeVisible();
      await settleLayout(page);
      await page.screenshot({
        path: `${SHOT_DIR}/${shot.name.replace('.png', '-notes.png')}`,
        animations: 'disabled',
      });
      await notes.click();
      await expect(page.locator('#reader-notes')).toHaveCount(0);
    }

    // The glyph-mode annotation filters are the cramped controls the visual
    // pass has to check; shoot the flyout wherever the toggle exists. Read the
    // toggle state instead of assuming the flyout starts closed.
    const annotations = annotationsToggle(page);
    if ((await annotations.count()) > 0) {
      if ((await annotations.getAttribute('aria-expanded')) !== 'true') await annotations.click();
      await expect(page.locator('#reader-annotations')).toBeVisible();
      await page.screenshot({
        path: `${SHOT_DIR}/${shot.name.replace('.png', '-annotations.png')}`,
        animations: 'disabled',
      });

      await annotations.click();
      await expect(page.locator('#reader-annotations')).toHaveCount(0);
    }
  }
});
