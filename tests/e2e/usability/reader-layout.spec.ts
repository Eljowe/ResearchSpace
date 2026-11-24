import { expect, test, type Locator, type Page } from '@playwright/test';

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
const RAIL_SPLIT_KEY = 'researchSpace.reader.railSplit.v2';
/** The pre-fix key; cleared so an old inverted split cannot leak into a test. */
const LEGACY_RAIL_SPLIT_KEY = 'researchSpace.reader.railSplit.v1';
const BRIEF_SPLIT_KEY = 'researchSpace.reader.briefSplit.v1';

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
    ([panes, notes, split, legacySplit, briefSplit]) => {
      window.localStorage.removeItem(panes);
      window.localStorage.removeItem(notes);
      window.localStorage.removeItem(split);
      window.localStorage.removeItem(legacySplit);
      window.localStorage.removeItem(briefSplit);
    },
    [
      PANE_STORAGE_KEY,
      NOTES_OPEN_KEY,
      RAIL_SPLIT_KEY,
      LEGACY_RAIL_SPLIT_KEY,
      BRIEF_SPLIT_KEY,
    ] as const,
  );
}

/* ------------------------------------------------------ rail split (M6-14) */

interface RailSplitMetrics {
  rail: number;
  sections: number;
  annotations: number;
  railTop: number;
  headTop: number;
  headBottom: number;
  sectionsTop: number;
  sectionsBottom: number;
  annotationsTop: number;
  annotationsBottom: number;
  footerTop: number;
  footerBottom: number;
  railBottom: number;
  sectionsOverflow: string;
  annotationsOverflow: string;
}

/** The section list, the annotation panel and the footer, in one round trip. */
async function readRailSplitMetrics(page: Page): Promise<RailSplitMetrics> {
  return page.evaluate(() => {
    const rail = document.querySelector<HTMLElement>('#reader-rail');
    const head = document.querySelector<HTMLElement>('#reader-rail .reader-rail__head');
    const sections = document.querySelector<HTMLElement>('#reader-rail .reader-rail__scroll');
    const annotations = document.querySelector<HTMLElement>('#reader-rail .annotation-inspector');
    const footer = document.querySelector<HTMLElement>('#reader-rail .reader-rail__footer');
    if (
      rail === null ||
      head === null ||
      sections === null ||
      annotations === null ||
      footer === null
    ) {
      throw new Error('the rail split is not rendered');
    }

    const railBox = rail.getBoundingClientRect();
    const headBox = head.getBoundingClientRect();
    const sectionsBox = sections.getBoundingClientRect();
    const annotationsBox = annotations.getBoundingClientRect();
    const footerBox = footer.getBoundingClientRect();
    return {
      rail: railBox.height,
      sections: sectionsBox.height,
      annotations: annotationsBox.height,
      railTop: railBox.top,
      headTop: headBox.top,
      headBottom: headBox.bottom,
      sectionsTop: sectionsBox.top,
      sectionsBottom: sectionsBox.bottom,
      annotationsTop: annotationsBox.top,
      annotationsBottom: annotationsBox.bottom,
      footerTop: footerBox.top,
      footerBottom: footerBox.bottom,
      railBottom: railBox.bottom,
      sectionsOverflow: getComputedStyle(sections).overflowY,
      annotationsOverflow: getComputedStyle(annotations).overflowY,
    };
  });
}

/** Drag the horizontal split handle by `deltaY` px with the mouse. */
async function dragAnnotations(page: Page, deltaY: number): Promise<void> {
  const handle = page.getByRole('separator', { name: 'Resize annotations' });
  const box = await handle.boundingBox();
  expect(box, 'the annotations split handle has no box').not.toBeNull();
  if (box === null) return;

  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x, y + deltaY, { steps: 5 });
  await page.mouse.up();
  await settleLayout(page);
}

for (const viewport of [
  { width: 1440, height: 900 },
  { width: 1100, height: 700 },
] as const) {
  test(`the rail split follows the pointer, steps and persists at ${viewport.width}x${viewport.height}`, async ({
    page,
  }) => {
    const errors = trackErrors(page);
    await openReader(page, viewport.width, viewport.height);

    // Start from no stored choice, so the assertion below is the out-of-box one.
    await clearReaderStorage(page);
    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('data-app-ready', 'true');
    await expect(page.locator('.reader-doc .doc__title')).toBeVisible();
    await settleLayout(page);

    const handle = page.getByRole('separator', { name: 'Resize annotations' });
    await expect(handle).toBeVisible();
    await expect(handle).toHaveAttribute('aria-orientation', 'horizontal');
    await expect(handle).toHaveAttribute('aria-valuenow', /\d+/);

    const before = await readRailSplitMetrics(page);
    expect(
      before.annotations,
      `the default annotation panel is not usable out of the box (${before.annotations} px)`,
    ).toBeGreaterThanOrEqual(300);

    // At 1440x900 the default split must show the filters and at least two
    // passage rows with no scrolling: that is the point of the taller default.
    if (viewport.width === 1440) {
      const visible = await page.evaluate(() => {
        const panel = document.querySelector<HTMLElement>('#reader-rail .annotation-inspector');
        if (panel === null) throw new Error('the annotation panel is not rendered');
        const filters = panel.querySelector<HTMLElement>(
          '[aria-label="Filter annotations by colour"]',
        );
        const rows = [...panel.querySelectorAll<HTMLElement>('[data-annotation-row]')];
        const panelBox = panel.getBoundingClientRect();
        const inside = (element: HTMLElement): boolean => {
          const box = element.getBoundingClientRect();
          return box.top >= panelBox.top - 1 && box.bottom <= panelBox.bottom + 1;
        };
        return {
          rows: rows.length,
          filtersInside: filters !== null && inside(filters),
          twoRowsInside: rows.length >= 2 && rows.slice(0, 2).every(inside),
        };
      });
      expect(visible.rows, 'the stub reader has no passages to show').toBeGreaterThanOrEqual(2);
      expect(visible.filtersInside, 'the annotation filters are not visible by default').toBe(true);
      expect(visible.twoRowsInside, 'fewer than two passages are visible by default').toBe(true);
    }

    // Down moves the boundary down: the inspector below shrinks and the section
    // list above grows by the same amount.
    await dragAnnotations(page, 24);
    const draggedDown = await readRailSplitMetrics(page);
    expect(
      Math.abs(before.annotations - draggedDown.annotations - 24),
      `dragging down moved the annotation panel ${draggedDown.annotations - before.annotations} px`,
    ).toBeLessThanOrEqual(2);
    expect(
      Math.abs(draggedDown.sections - before.sections - 24),
      'dragging down did not grow the section list',
    ).toBeLessThanOrEqual(2);

    // Up reverses it.
    await dragAnnotations(page, -24);
    const draggedUp = await readRailSplitMetrics(page);
    expect(
      Math.abs(draggedUp.annotations - before.annotations),
      `dragging up did not restore the default split (${before.annotations} -> ${draggedUp.annotations})`,
    ).toBeLessThanOrEqual(2);

    // ArrowDown shrinks the inspector, ArrowUp grows it back.
    await handle.focus();
    const beforeKey = await readRailSplitMetrics(page);
    await page.keyboard.press('ArrowDown');
    await settleLayout(page);
    const down = await readRailSplitMetrics(page);
    expect(
      Math.abs(beforeKey.annotations - down.annotations - 16),
      `ArrowDown changed the annotation panel by ${down.annotations - beforeKey.annotations} px`,
    ).toBeLessThanOrEqual(1);

    await page.keyboard.press('ArrowUp');
    await settleLayout(page);
    const up = await readRailSplitMetrics(page);
    expect(
      Math.abs(up.annotations - beforeKey.annotations),
      'ArrowUp did not undo the 16 px step',
    ).toBeLessThanOrEqual(1);

    // The commit (keyboard or release) is what storage holds, not every pixel.
    const stored = await page.evaluate((key) => window.localStorage.getItem(key), RAIL_SPLIT_KEY);
    expect(JSON.parse(stored ?? 'null')).toEqual({ annotations: Math.round(up.annotations) });

    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('data-app-ready', 'true');
    await expect(page.locator('.reader-doc .doc__title')).toBeVisible();
    await expect(page.getByRole('separator', { name: 'Resize annotations' })).toBeVisible();
    await settleLayout(page);

    const reloaded = await readRailSplitMetrics(page);
    expect(
      Math.abs(reloaded.annotations - up.annotations),
      `the split changed across the reload (${up.annotations} -> ${reloaded.annotations})`,
    ).toBeLessThanOrEqual(2);

    await clearReaderStorage(page);
    expect(errors, `page errors: ${errors.join(' | ')}`).toEqual([]);
  });
}

test('the rail split keeps both floors and the footer when the window shrinks', async ({
  page,
}) => {
  const errors = trackErrors(page);
  await openReader(page, 1440, 900);

  const handle = page.getByRole('separator', { name: 'Resize annotations' });
  await handle.focus();
  await page.keyboard.press('End');
  await settleLayout(page);
  const tall = await readRailSplitMetrics(page);
  expect(tall.annotations, 'End did not grow the annotation panel').toBeGreaterThan(280);

  await page.setViewportSize({ width: 1440, height: 600 });
  await settleLayout(page);
  const shorter = await readRailSplitMetrics(page);
  expect(shorter.annotations, 'the annotation panel fell under its floor').toBeGreaterThanOrEqual(
    200,
  );
  expect(
    shorter.sections,
    'the section list fell under its floor',
  ).toBeGreaterThanOrEqual(120);
  expect(shorter.footerBottom, 'the rail footer was pushed below the rail').toBeLessThanOrEqual(
    shorter.railBottom + 1,
  );

  // The tightest supported full-mode window: 640x480 is the minimum, and a
  // 1100x480 reader is full mode. The rail there is 378 px tall; the reserves
  // leave 130 px for the annotation panel, so every box - head, sections,
  // panel and the footer's whole padded box - stays inside it.
  await page.setViewportSize({ width: 1100, height: 480 });
  await settleLayout(page);
  const tight = await readRailSplitMetrics(page);
  expect(tight.annotations, 'the annotation panel fell under its floor').toBeGreaterThanOrEqual(
    130,
  );
  expect(
    tight.sections,
    'the section list fell under its floor at 1100x480',
  ).toBeGreaterThanOrEqual(120);
  for (const [label, top, bottom] of [
    ['the rail head', tight.headTop, tight.headBottom],
    ['the section list', tight.sectionsTop, tight.sectionsBottom],
    ['the annotation panel', tight.annotationsTop, tight.annotationsBottom],
    ['the rail footer', tight.footerTop, tight.footerBottom],
  ] as const) {
    expect(top, `${label} starts above the rail at 1100x480`).toBeGreaterThanOrEqual(
      tight.railTop - 1,
    );
    expect(bottom, `${label} runs past the rail at 1100x480`).toBeLessThanOrEqual(
      tight.railBottom + 1,
    );
  }
  expect(
    tight.sectionsTop,
    'the section list overlaps the rail head at 1100x480',
  ).toBeGreaterThanOrEqual(tight.headBottom - 1);
  expect(
    tight.footerTop,
    'the rail footer overlaps the annotation panel at 1100x480',
  ).toBeGreaterThanOrEqual(tight.annotationsBottom - 1);
  expect(tight.sectionsOverflow, 'the section list does not keep its own scroll').toBe('auto');
  expect(tight.annotationsOverflow, 'the annotation panel does not keep its own scroll').toBe(
    'auto',
  );

  await clearReaderStorage(page);
  expect(errors, `page errors: ${errors.join(' | ')}`).toEqual([]);
});

test('the rail split handle is absent when the rail is a glyph strip', async ({ page }) => {
  const errors = trackErrors(page);

  await openReader(page, 900, 700);
  await expect(page.locator('html')).toHaveAttribute('data-shell', 'compact');
  await expect(page.getByRole('separator', { name: 'Resize annotations' })).toHaveCount(0);

  // The flyout the glyph rail uses fills its own frame, so it needs no split.
  await annotationsToggle(page).click();
  await expect(page.locator('#reader-annotations')).toBeVisible();
  await expect(page.getByRole('separator', { name: 'Resize annotations' })).toHaveCount(0);

  await clearReaderStorage(page);
  expect(errors, `page errors: ${errors.join(' | ')}`).toEqual([]);
});

test('rail split screenshots at 1440x900', async ({ page }) => {
  const errors = trackErrors(page);
  await openReader(page, 1440, 900);

  // Start from no stored choice, so the first shot is the default a fresh
  // reader meets: filters and passages visible without scrolling.
  await clearReaderStorage(page);
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-app-ready', 'true');
  await expect(page.locator('.reader-doc .doc__title')).toBeVisible();
  await settleLayout(page);
  await page.evaluate(async () => {
    await document.fonts.ready;
  });
  await page
    .locator('#reader-rail')
    .screenshot({ path: `${SHOT_DIR}/rail-split-default-1440x900.png`, animations: 'disabled' });

  // A downward drag must move the boundary down and shrink the inspector.
  await dragAnnotations(page, 60);
  await page
    .locator('#reader-rail')
    .screenshot({ path: `${SHOT_DIR}/rail-split-drag-down-1440x900.png`, animations: 'disabled' });

  const handle = page.getByRole('separator', { name: 'Resize annotations' });
  await handle.focus();
  await page.keyboard.press('End');
  await settleLayout(page);
  await page
    .locator('#reader-rail')
    .screenshot({ path: `${SHOT_DIR}/rail-split-tall.png`, animations: 'disabled' });

  await page.keyboard.press('Home');
  await settleLayout(page);
  await page
    .locator('#reader-rail')
    .screenshot({ path: `${SHOT_DIR}/rail-split-short.png`, animations: 'disabled' });

  await clearReaderStorage(page);
  expect(errors, `page errors: ${errors.join(' | ')}`).toEqual([]);
});

/* ------------------------------------------------------ brief split (M6) */

interface BriefSplitMetrics {
  pane: number;
  claims: number;
  grounding: number;
  claimsOverflow: string;
  groundingOverflow: string;
  groundingBottom: number;
  paneBottom: number;
}

/** The stub brief's claims region and grounding block, in one round trip. */
async function readBriefSplitMetrics(page: Page): Promise<BriefSplitMetrics> {
  return page.evaluate(() => {
    const pane = document.querySelector<HTMLElement>('#reader-brief');
    const claims = document.querySelector<HTMLElement>('#reader-brief .brief__scroll');
    const grounding = document.querySelector<HTMLElement>('#reader-brief .brief__grounding');
    if (pane === null || claims === null || grounding === null) {
      throw new Error('the brief split is not rendered');
    }

    const paneBox = pane.getBoundingClientRect();
    const claimsBox = claims.getBoundingClientRect();
    const groundingBox = grounding.getBoundingClientRect();
    return {
      pane: paneBox.height,
      claims: claimsBox.height,
      grounding: groundingBox.height,
      claimsOverflow: getComputedStyle(claims).overflowY,
      groundingOverflow: getComputedStyle(grounding).overflowY,
      groundingBottom: groundingBox.bottom,
      paneBottom: paneBox.bottom,
    };
  });
}

/** Drag the brief's horizontal split handle by `deltaY` px with the mouse. */
async function dragGrounding(page: Page, deltaY: number): Promise<void> {
  const handle = page.getByRole('separator', { name: 'Resize grounding' });
  const box = await handle.boundingBox();
  expect(box, 'the grounding split handle has no box').not.toBeNull();
  if (box === null) return;

  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x, y + deltaY, { steps: 5 });
  await page.mouse.up();
  await settleLayout(page);
}

test('the brief split drags, steps and persists at 1440x900', async ({ page }) => {
  const errors = trackErrors(page);
  await openReader(page, 1440, 900);

  // Start from no stored choice, so the assertions are the out-of-box ones.
  await clearReaderStorage(page);
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-app-ready', 'true');
  await expect(page.locator('.reader-doc .doc__title')).toBeVisible();
  await settleLayout(page);

  const handle = page.getByRole('separator', { name: 'Resize grounding' });
  await expect(handle).toBeVisible();
  await expect(handle).toHaveAttribute('aria-orientation', 'horizontal');
  await expect(handle).toHaveAttribute('aria-valuenow', /\d+/);

  const before = await readBriefSplitMetrics(page);
  expect(
    before.grounding,
    `the grounding block is not usable out of the box (${before.grounding} px)`,
  ).toBeGreaterThanOrEqual(240);
  expect(
    before.claims,
    `the claims list has no room out of the box (${before.claims} px)`,
  ).toBeGreaterThanOrEqual(160);
  expect(before.claimsOverflow, 'the claims list does not keep its own scroll').toBe('auto');
  expect(before.groundingOverflow, 'the grounding block does not keep its own scroll').toBe('auto');
  expect(
    before.groundingBottom,
    'the grounding block runs past the brief pane',
  ).toBeLessThanOrEqual(before.paneBottom + 1);

  // Down moves the divider down: the grounding block shrinks and the claims
  // list above grows by the same amount.
  await dragGrounding(page, 24);
  const draggedDown = await readBriefSplitMetrics(page);
  expect(
    Math.abs(before.grounding - draggedDown.grounding - 24),
    `dragging down moved the grounding block ${draggedDown.grounding - before.grounding} px`,
  ).toBeLessThanOrEqual(2);
  expect(
    Math.abs(draggedDown.claims - before.claims - 24),
    'dragging down did not grow the claims list',
  ).toBeLessThanOrEqual(2);

  // Up reverses it.
  await dragGrounding(page, -24);
  const draggedUp = await readBriefSplitMetrics(page);
  expect(
    Math.abs(draggedUp.grounding - before.grounding),
    `dragging up did not restore the split (${before.grounding} -> ${draggedUp.grounding})`,
  ).toBeLessThanOrEqual(2);

  // ArrowDown shrinks the grounding block by 16 px, ArrowUp grows it back.
  await handle.focus();
  const beforeKey = await readBriefSplitMetrics(page);
  await page.keyboard.press('ArrowDown');
  await settleLayout(page);
  const down = await readBriefSplitMetrics(page);
  expect(
    Math.abs(beforeKey.grounding - down.grounding - 16),
    `ArrowDown changed the grounding block by ${down.grounding - beforeKey.grounding} px`,
  ).toBeLessThanOrEqual(1);

  await page.keyboard.press('ArrowUp');
  await settleLayout(page);
  const up = await readBriefSplitMetrics(page);
  expect(
    Math.abs(up.grounding - beforeKey.grounding),
    'ArrowUp did not undo the 16 px step',
  ).toBeLessThanOrEqual(1);

  const stored = await page.evaluate((key) => window.localStorage.getItem(key), BRIEF_SPLIT_KEY);
  expect(JSON.parse(stored ?? 'null')).toEqual({ grounding: Math.round(up.grounding) });

  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-app-ready', 'true');
  await expect(page.locator('.reader-doc .doc__title')).toBeVisible();
  await expect(page.getByRole('separator', { name: 'Resize grounding' })).toBeVisible();
  await settleLayout(page);

  const reloaded = await readBriefSplitMetrics(page);
  expect(
    Math.abs(reloaded.grounding - up.grounding),
    `the split changed across the reload (${up.grounding} -> ${reloaded.grounding})`,
  ).toBeLessThanOrEqual(2);

  await clearReaderStorage(page);
  expect(errors, `page errors: ${errors.join(' | ')}`).toEqual([]);
});

test('brief split screenshots at 1440x900', async ({ page }) => {
  const errors = trackErrors(page);
  await openReader(page, 1440, 900);

  await clearReaderStorage(page);
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-app-ready', 'true');
  await expect(page.locator('.reader-doc .doc__title')).toBeVisible();
  await settleLayout(page);
  await page.evaluate(async () => {
    await document.fonts.ready;
  });
  await page
    .locator('#reader-brief')
    .screenshot({ path: `${SHOT_DIR}/brief-split-default-1440x900.png`, animations: 'disabled' });

  // A downward drag grows the claims list and shrinks the grounding block.
  await dragGrounding(page, 60);
  await page
    .locator('#reader-brief')
    .screenshot({ path: `${SHOT_DIR}/brief-split-drag-down-1440x900.png`, animations: 'disabled' });

  await clearReaderStorage(page);
  expect(errors, `page errors: ${errors.join(' | ')}`).toEqual([]);
});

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

/**
 * One separator's box and its grip's resting box and colour, in one round trip.
 * The caller has already asserted the separator is visible.
 */
async function readHandleRest(page: Page, label: string): Promise<HandleRest> {
  return page.getByRole('separator', { name: label, exact: true }).evaluate((handle) => {
    const grip = handle.querySelector<HTMLElement>('.resize-handle__grip');
    const box = handle.getBoundingClientRect();
    const gripBox = grip?.getBoundingClientRect();
    return {
      width: box.width,
      height: box.height,
      gripWidth: gripBox?.width ?? 0,
      gripHeight: gripBox?.height ?? 0,
      gripBackground: grip === null ? '' : getComputedStyle(grip).backgroundColor,
    };
  });
}

interface HandleRest {
  width: number;
  height: number;
  gripWidth: number;
  gripHeight: number;
  gripBackground: string;
}

/** A handle must be grabbable and carry a visible mark before any hover. */
function expectDraggableAtRest(handle: HandleRest, where: string): void {
  expect(handle.width, `${where} is too narrow to grab`).toBeGreaterThanOrEqual(6);
  expect(handle.height, `${where} has no height`).toBeGreaterThan(0);
  expect(handle.gripWidth, `${where} has no grip`).toBeGreaterThanOrEqual(2);
  expect(handle.gripHeight, `${where} has no grip`).toBeGreaterThanOrEqual(2);
  // The grip is drawn at rest: a transparent bar would leave the boundary
  // reading as a fixed edge, which is the bug this guards.
  expect(handle.gripBackground, `${where} has no computed background`).not.toBe('');
  expect(handle.gripBackground, `${where}'s grip is transparent at rest`).not.toBe('transparent');
  expect(handle.gripBackground, `${where}'s grip is transparent at rest`).not.toBe(
    'rgba(0, 0, 0, 0)',
  );
}

/** A crop around a boundary, wide enough to show both neighbouring panes. */
async function shootBoundary(page: Page, handle: Locator, name: string): Promise<void> {
  const box = await handle.boundingBox();
  expect(box, `${name} has no box to shoot`).not.toBeNull();
  if (box === null) return;

  const horizontal = box.width > box.height;
  const clip = horizontal
    ? {
        x: Math.max(0, box.x + box.width / 2 - 90),
        y: Math.max(0, box.y - 36),
        width: 180,
        height: 80,
      }
    : {
        x: Math.max(0, box.x - 56),
        y: Math.max(0, box.y + box.height / 2 - 90),
        width: 120,
        height: 180,
      };
  await page.screenshot({ path: `${SHOT_DIR}/${name}.png`, clip, animations: 'disabled' });
}

test('every pane boundary shows a draggable grip at rest', async ({ page }) => {
  const errors = trackErrors(page);

  await openReader(page, 1440, 900);
  await expect(page.locator('html')).toHaveAttribute('data-shell', 'full');

  // The brief is the open auxiliary pane at 1440, so its boundary and the
  // rail's are the two vertical handles on screen right now.
  await expect(page.locator('.resize-handle--brief')).toBeVisible();
  expectDraggableAtRest(await readHandleRest(page, 'Resize section rail'), 'the rail handle');
  expectDraggableAtRest(await readHandleRest(page, 'Resize brief'), 'the brief handle');
  expectDraggableAtRest(await readHandleRest(page, 'Resize annotations'), 'the rail split handle');

  const rail = page.getByRole('separator', { name: 'Resize section rail' });
  const split = page.getByRole('separator', { name: 'Resize annotations' });

  await toolbarButton(page, 'Notes').click();
  await expect(page.locator('#reader-notes')).toBeVisible();
  await settleLayout(page);

  // At 1440 the body still fits the rail, both panes, their handles and the
  // document's 420 px measure, so the brief stays and both boundaries are on
  // screen at once.
  await expect(page.locator('#reader-brief')).toBeVisible();
  expectDraggableAtRest(await readHandleRest(page, 'Resize notes margin'), 'the notes handle');
  expectDraggableAtRest(await readHandleRest(page, 'Resize brief'), 'the brief handle');
  expectDraggableAtRest(await readHandleRest(page, 'Resize section rail'), 'the rail handle');
  expectDraggableAtRest(await readHandleRest(page, 'Resize annotations'), 'the rail split handle');

  await page.evaluate(async () => {
    await document.fonts.ready;
  });
  const notes = page.getByRole('separator', { name: 'Resize notes margin' });
  await shootBoundary(page, rail, 'handle-rail-1440x900');
  await shootBoundary(page, notes, 'handle-notes-1440x900');
  await shootBoundary(page, split, 'handle-split-1440x900');
  await page.screenshot({
    path: `${SHOT_DIR}/handle-1440x900-notes.png`,
    animations: 'disabled',
  });

  // At 1280x800 the body cannot afford both columns, so the brief's handle
  // leaves with its pane instead of hovering over the notes margin.
  await page.setViewportSize({ width: 1280, height: 800 });
  await settleLayout(page);
  await expect(page.locator('#reader-notes')).toBeVisible();
  await expect(page.locator('#reader-brief')).toBeHidden();
  await expect(page.locator('.resize-handle--brief')).toBeHidden();
  await expect(page.locator('.resize-handle--notes')).toBeVisible();

  // Back on a wide window the brief returns on its toggle, and all three
  // vertical boundaries are on screen together again.
  await page.setViewportSize({ width: 1920, height: 1080 });
  await settleLayout(page);
  if ((await toolbarButton(page, 'Brief').getAttribute('aria-expanded')) !== 'true') {
    await toolbarButton(page, 'Brief').click();
  }
  await expect(page.locator('#reader-brief')).toBeVisible();
  await expect(page.locator('#reader-notes')).toBeVisible();
  await settleLayout(page);

  for (const label of ['Resize section rail', 'Resize brief', 'Resize notes margin'] as const) {
    expectDraggableAtRest(await readHandleRest(page, label), `the ${label} at 1920x1080`);
  }

  await shootBoundary(
    page,
    page.getByRole('separator', { name: 'Resize brief', exact: true }),
    'handle-brief-1920x1080',
  );

  await clearReaderStorage(page);
  expect(errors, `page errors: ${errors.join(' | ')}`).toEqual([]);
});

test('the auxiliary fit keeps both panes at 1440 and one at 1280', async ({ page }) => {
  const errors = trackErrors(page);
  await openReader(page, 1440, 900);

  // Start from the defaults: the brief column open, the notes margin closed.
  await clearReaderStorage(page);
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-app-ready', 'true');
  await expect(page.locator('.reader-doc .doc__title')).toBeVisible();
  await settleLayout(page);

  const brief = page.locator('#reader-brief');
  const notes = page.locator('#reader-notes');
  const doc = page.locator('.reader-doc');

  await toolbarButton(page, 'Notes').click();
  await expect(notes).toBeVisible();
  await expect(brief).toBeVisible();
  await settleLayout(page);

  // Both columns share the body because the same arithmetic the layout uses
  // says the floors plus the 420 px document fit; the brief gives up 40 px of
  // its stored 340 to pay for the notes.
  await expect(page.locator('.reader')).not.toHaveClass(/\breader--single-aux\b/);
  await expect(page.locator('.resize-handle--brief')).toBeVisible();
  await expect(page.locator('.resize-handle--notes')).toBeVisible();

  const docBox = await doc.boundingBox();
  expect(docBox, 'the document pane has no box with both panes open').not.toBeNull();
  expect(
    docBox?.width ?? 0,
    'the document fell under its 420 px measure with both panes open',
  ).toBeGreaterThanOrEqual(420);

  const briefWidth = await brief.evaluate((element) => element.clientWidth);
  expect(
    Math.abs(briefWidth - 300),
    `the brief is not at its fitted width (${briefWidth} px, expected about 300)`,
  ).toBeLessThanOrEqual(4);
  const notesWidth = await notes.evaluate((element) => element.clientWidth);
  expect(
    Math.abs(notesWidth - 300),
    `the notes margin is not at its fitted width (${notesWidth} px, expected about 300)`,
  ).toBeLessThanOrEqual(4);

  await page.evaluate(async () => {
    await document.fonts.ready;
  });
  await page.screenshot({
    path: `${SHOT_DIR}/pane-fit-1440x900-both.png`,
    animations: 'disabled',
  });

  // At 1280x800 the floors and the measure no longer fit, so the just-opened
  // notes margin stays and the brief follows its class out of layout.
  await page.setViewportSize({ width: 1280, height: 800 });
  await settleLayout(page);
  await expect(notes).toBeVisible();
  await expect(brief).toBeHidden();
  await expect(page.locator('.reader')).toHaveClass(/\breader--single-aux\b/);
  await expect(page.locator('.resize-handle--brief')).toBeHidden();

  await clearReaderStorage(page);
  expect(errors, `page errors: ${errors.join(' | ')}`).toEqual([]);
});

test('the brief resizes past its old 520 px maximum at 1440x900', async ({ page }) => {
  const errors = trackErrors(page);

  await openReader(page, 1440, 900);
  await clearReaderStorage(page);
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-app-ready', 'true');
  await expect(page.locator('.reader-doc .doc__title')).toBeVisible();
  await settleLayout(page);

  // Collapse the section rail so the brief can take its full new range without
  // the document dropping under its floor.
  await toolbarButton(page, 'Sections').click();
  await expect(page.locator('#reader-rail')).toBeHidden();
  await settleLayout(page);

  const handle = page.getByRole('separator', { name: 'Resize brief', exact: true });
  const box = await handle.boundingBox();
  expect(box, 'the brief resize handle has no box').not.toBeNull();
  if (box === null) return;

  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 364, y, { steps: 6 });
  await page.mouse.up();
  await settleLayout(page);

  const brief = page.locator('#reader-brief');
  const width = await brief.evaluate((element) => element.clientWidth);
  expect(width, `the brief did not grow past 520 px (${width} px)`).toBeGreaterThan(520);
  expect(Math.abs(width - 704), `the brief is ${width} px, expected about 704`).toBeLessThanOrEqual(
    6,
  );

  await page.evaluate(async () => {
    await document.fonts.ready;
  });
  await page.screenshot({
    path: `${SHOT_DIR}/pane-brief-wide-1440x900.png`,
    animations: 'disabled',
  });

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
