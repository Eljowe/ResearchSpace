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
