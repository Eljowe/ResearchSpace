import { expect, test, type Page } from '@playwright/test';

/**
 * Shell width modes: the rail and topbar must stay inside the window at every
 * supported width, with no control clipped under a non-scrolling ancestor.
 *
 * This is the regression guard for the shell that used to refuse a window
 * under 1100 px: between roughly 900 and 960 the right-hand cluster sat
 * off-screen and unclickable. The mode names come from
 * `src/lib/layout/breakpoints.ts`; the boundaries here are the same numbers on
 * purpose, so a change to one without the other fails.
 */

const SHOT_DIR = '.hallmark/shell';

const SELECTORS = [
  '.rail',
  '.topbar__name',
  '.topbar__search',
  '.topbar__right',
  '.project-chip',
  '.project-chip__trigger',
  '.topbar__status',
] as const;

const WIDTHS: readonly { width: number; mode: string }[] = [
  { width: 640, mode: 'tight' },
  { width: 700, mode: 'tight' },
  { width: 720, mode: 'narrow' },
  { width: 800, mode: 'narrow' },
  { width: 900, mode: 'compact' },
  { width: 960, mode: 'compact' },
  { width: 1024, mode: 'compact' },
  { width: 1099, mode: 'compact' },
  { width: 1100, mode: 'full' },
  { width: 1280, mode: 'full' },
  { width: 1440, mode: 'full' },
];

interface ElementMetric {
  selector: string;
  display: string;
  left: number;
  right: number;
  width: number;
  clientWidth: number;
}

/**
 * The static boot splash in index.html stays up until App.tsx sets
 * `data-app-ready` after the first route has painted; measuring or shooting
 * before that catches the splash, not the shell. The library title and its
 * first row prove the route itself rendered.
 */
async function waitForShellReady(page: Page): Promise<void> {
  await expect(page.locator('html')).toHaveAttribute('data-app-ready', 'true');
  await expect(page.locator('.page__title')).toHaveText('Library');
  await expect(page.locator('tbody tr.library-row').first()).toBeVisible();
}

async function measureShell(page: Page): Promise<ElementMetric[]> {
  return page.evaluate((selectors) => {
    return selectors.map((selector) => {
      const element = document.querySelector<HTMLElement>(selector);
      if (element === null) throw new Error(`Shell element missing: ${selector}`);
      const rect = element.getBoundingClientRect();
      return {
        selector,
        display: getComputedStyle(element).display,
        left: rect.left,
        right: rect.right,
        width: rect.width,
        clientWidth: element.clientWidth,
      };
    });
  }, SELECTORS);
}

test('shell controls stay inside the window at every supported width', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(`pageerror: ${error.message}`));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(`console.error: ${message.text()}`);
  });

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/#/');
  await waitForShellReady(page);
  await expect(page.locator('.topbar__status')).toBeVisible();

  for (const { width, mode } of WIDTHS) {
    await page.setViewportSize({ width, height: 800 });
    // The hook runs on resize; this also proves the attribute follows the width.
    await expect(page.locator('html')).toHaveAttribute('data-shell', mode);

    const metrics = await measureShell(page);
    for (const metric of metrics) {
      const where = `${metric.selector} at ${width}px (${mode})`;
      if (metric.display === 'none') {
        // Hidden on purpose below the compact mode; it occupies no space.
        expect(metric.width, `${where} is hidden but still has width`).toBe(0);
        continue;
      }
      expect(metric.clientWidth, `${where} has no content box`).toBeGreaterThan(0);
      expect(metric.left, `${where} is clipped on the left`).toBeGreaterThanOrEqual(-1);
      expect(metric.right, `${where} is clipped on the right`).toBeLessThanOrEqual(width + 1);
    }

    // A squeezed right cluster used to let the chip button overflow its slot
    // and sit under the model pill: in-bounds alone does not catch that.
    const metricFor = (selector: string): ElementMetric => {
      const metric = metrics.find((candidate) => candidate.selector === selector);
      if (metric === undefined) throw new Error(`Missing metric: ${selector}`);
      return metric;
    };
    expect(
      metricFor('.topbar__search').right,
      `search overlaps the project chip at ${width}px`,
    ).toBeLessThanOrEqual(metricFor('.project-chip__trigger').left + 1);
    expect(
      metricFor('.project-chip__trigger').right,
      `project chip overlaps the model pill at ${width}px`,
    ).toBeLessThanOrEqual(metricFor('.topbar__status').left + 1);

    const pageOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(pageOverflow, `document overflows horizontally at ${width}px`).toBeLessThanOrEqual(1);
  }

  // The tightest width must still hand the two right-hand menus to the pointer.
  await page.setViewportSize({ width: 640, height: 480 });
  await expect(page.locator('html')).toHaveAttribute('data-shell', 'tight');

  await page.locator('.project-chip__trigger').click();
  await expect(page.getByRole('dialog', { name: 'Project menu' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog', { name: 'Project menu' })).toHaveCount(0);

  await page.locator('.topbar__status').click();
  await expect(page.getByRole('dialog', { name: 'Model menu' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog', { name: 'Model menu' })).toHaveCount(0);

  expect(errors, `page errors: ${errors.join(' | ')}`).toEqual([]);
});

test('shell screenshots at the three reported sizes', async ({ page }) => {
  test.setTimeout(60_000);

  const shots: readonly { width: number; height: number; name: string }[] = [
    { width: 640, height: 480, name: 'shell-640x480.png' },
    { width: 960, height: 1040, name: 'shell-960x1040.png' },
    { width: 1280, height: 800, name: 'shell-1280x800.png' },
  ];

  for (const shot of shots) {
    await page.setViewportSize({ width: shot.width, height: shot.height });
    await page.goto('/#/');
    await waitForShellReady(page);
    await expect(page.locator('.topbar__status')).toBeVisible();
    await page.evaluate(async () => {
      await document.fonts.ready;
    });
    await page.screenshot({ path: `${SHOT_DIR}/${shot.name}`, animations: 'disabled' });
  }
});

/**
 * The top-bar control must collapse the shell rail at every width, survive a
 * reload, keep focus on itself, and stay independent of the reader's own
 * section rail. These are the keys the tests below deliberately change.
 */
const RAIL_STORAGE_KEY = 'researchSpace.railCollapsed';
const READER_PANES_KEY = 'researchSpace.reader.panes.v1';

const RAIL_VIEWPORTS: readonly { width: number; height: number; shell: string }[] = [
  { width: 1440, height: 900, shell: 'full' },
  { width: 640, height: 480, shell: 'tight' },
];

async function clearRailStorage(page: Page): Promise<void> {
  await page.evaluate(
    (keys) => {
      for (const key of keys) window.localStorage.removeItem(key);
    },
    [RAIL_STORAGE_KEY, READER_PANES_KEY],
  );
}

/** The toggle's accessible name flips with the state; the class does not. */
function railToggle(page: Page) {
  return page.locator('.topbar__rail-toggle');
}

for (const viewport of RAIL_VIEWPORTS) {
  test(`the navigation rail collapses, persists and keeps focus at ${viewport.width}x${viewport.height}`, async ({
    page,
  }) => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(`pageerror: ${error.message}`));
    page.on('console', (message) => {
      if (message.type() === 'error') errors.push(`console.error: ${message.text()}`);
    });

    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    await page.goto('/#/');
    await waitForShellReady(page);
    await expect(page.locator('html')).toHaveAttribute('data-shell', viewport.shell);

    const toggle = railToggle(page);
    const rail = page.locator('#app-rail');
    const content = page.locator('.content');

    await expect(toggle).toBeVisible();
    await expect(toggle).toHaveAttribute('aria-controls', 'app-rail');
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await expect(toggle).toHaveAccessibleName('Hide navigation');
    await expect(rail).toBeVisible();

    const railBox = await rail.boundingBox();
    const openBox = await content.boundingBox();
    expect(railBox, 'the rail has no box').not.toBeNull();
    expect(openBox, 'the content has no box').not.toBeNull();
    const railWidth = railBox?.width ?? 0;
    const openWidth = openBox?.width ?? 0;
    expect(railWidth, 'the rail has no width to give up').toBeGreaterThanOrEqual(48);

    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(toggle).toHaveAccessibleName('Show navigation');
    await expect(page.locator('html')).toHaveAttribute('data-rail', 'collapsed');
    await expect(rail).toBeHidden();
    await expect
      .poll(() => page.evaluate((key) => window.localStorage.getItem(key), RAIL_STORAGE_KEY))
      .toBe('true');

    const collapsedWidth = (await content.boundingBox())?.width ?? 0;
    expect(
      Math.abs(collapsedWidth - openWidth - railWidth),
      `content grew by ${(collapsedWidth - openWidth).toFixed(1)}px, not the rail's ${railWidth}px`,
    ).toBeLessThanOrEqual(2);

    await page.reload();
    await waitForShellReady(page);
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(rail).toBeHidden();

    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await expect(toggle).toHaveAccessibleName('Hide navigation');
    await expect(rail).toBeVisible();
    const restoredWidth = (await content.boundingBox())?.width ?? 0;
    expect(Math.abs(restoredWidth - openWidth)).toBeLessThanOrEqual(2);

    await page.reload();
    await waitForShellReady(page);
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await expect(rail).toBeVisible();

    // The button is a real focus stop: Enter toggles and focus stays on it.
    await toggle.focus();
    await expect(toggle).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(rail).toBeHidden();
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(toggle).toBeFocused();
    const focusStayed = await page.evaluate(
      () => document.activeElement?.classList.contains('topbar__rail-toggle') ?? false,
    );
    expect(focusStayed, 'focus left the toggle for the hidden rail').toBe(true);

    await clearRailStorage(page);
    expect(errors, `page errors: ${errors.join(' | ')}`).toEqual([]);
  });
}

test('the shell rail and the reader section rail toggle independently', async ({ page }) => {
  test.setTimeout(90_000);

  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(`pageerror: ${error.message}`));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(`console.error: ${message.text()}`);
  });

  await page.setViewportSize({ width: 900, height: 700 });
  await page.goto('/#/reader/src-001');
  await expect(page.locator('html')).toHaveAttribute('data-app-ready', 'true');
  await expect(page.locator('.reader-doc .doc__title')).toBeVisible();

  const toggle = railToggle(page);
  const appRail = page.locator('#app-rail');
  const sections = page
    .locator('.reader__toolbar')
    .getByRole('button', { name: 'Sections', exact: true });
  const readerRail = page.locator('#reader-rail');

  await expect(sections).toHaveAttribute('aria-expanded', 'true');
  await expect(readerRail).toBeVisible();

  // Collapsing the shell rail leaves the reader's own section rail alone.
  await toggle.click();
  await expect(appRail).toBeHidden();
  await expect(readerRail).toBeVisible();
  await expect(sections).toHaveAttribute('aria-expanded', 'true');

  await sections.click();
  await expect(sections).toHaveAttribute('aria-expanded', 'false');
  await expect(readerRail).toBeHidden();

  // Restoring the shell rail must not resurrect the section rail.
  await toggle.click();
  await expect(appRail).toBeVisible();
  await expect(readerRail).toBeHidden();

  await sections.click();
  await expect(sections).toHaveAttribute('aria-expanded', 'true');
  await expect(readerRail).toBeVisible();

  await clearRailStorage(page);
  expect(errors, `page errors: ${errors.join(' | ')}`).toEqual([]);
});

test('shell screenshots at 1440x900 with the rail expanded and collapsed', async ({ page }) => {
  test.setTimeout(60_000);

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/#/');
  await waitForShellReady(page);
  await expect(page.locator('.topbar__status')).toBeVisible();
  await page.evaluate(async () => {
    await document.fonts.ready;
  });
  await page.screenshot({
    path: `${SHOT_DIR}/shell-rail-expanded-1440x900.png`,
    animations: 'disabled',
  });

  await railToggle(page).click();
  await expect(page.locator('#app-rail')).toBeHidden();
  await page.screenshot({
    path: `${SHOT_DIR}/shell-rail-collapsed-1440x900.png`,
    animations: 'disabled',
  });

  await clearRailStorage(page);
});
