import { expect, test, type Locator, type Page } from '@playwright/test';

/**
 * Browser-mode regression for the reader selection toolbar (TASKS M3-01).
 *
 * The resting toolbar used to be a fixed 306px row whose four swatches, rule and
 * three buttons needed roughly 370px, so `Close` rendered outside the bordered
 * box and over the document. The toolbar now sizes to its content and is placed
 * from its measured box; this spec holds every visible control inside that box
 * (and the box inside the viewport) at three window sizes, in every mode, so the
 * overflow cannot come back unnoticed.
 */

test.describe.configure({ timeout: 90_000 });

const STUB_TITLE = 'Sparse Routing in Transformer Language Models: An Empirical Study';
/** A viewport that showed the overflow, a mid-size one and the shortest target. */
const VIEWPORTS = [
  { width: 1440, height: 900 },
  { width: 960, height: 700 },
  { width: 640, height: 480 },
] as const;

/** Collect uncaught page errors; the test asserts the list stayed empty. */
function trackPageErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  return errors;
}

async function openStubReader(page: Page): Promise<void> {
  await page.goto('/#/reader/src-001');
  await expect(page.locator('html')).toHaveAttribute('data-app-ready', 'true', { timeout: 20_000 });
  await expect(page.locator('.reader__title')).toHaveText(STUB_TITLE, { timeout: 20_000 });
}

/** Select a stub sentence the same way a mouse selection ends in the reader. */
async function openSelectionToolbar(page: Page): Promise<Locator> {
  const sentence = page.locator('.doc__sentence', { hasText: 'Sparse routing has become' });
  await expect(sentence).toBeVisible();
  await sentence.selectText();
  await page.dispatchEvent('.reader-doc__scroll', 'mouseup');

  const toolbar = page.getByRole('toolbar', { name: 'Selection actions' });
  await expect(toolbar).toBeVisible();
  return toolbar;
}

interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

function contains(outer: Box, inner: Box, tolerance = 0.5): boolean {
  return (
    inner.x >= outer.x - tolerance &&
    inner.y >= outer.y - tolerance &&
    inner.x + inner.width <= outer.x + outer.width + tolerance &&
    inner.y + inner.height <= outer.y + outer.height + tolerance
  );
}

/**
 * Every visible control must sit inside the toolbar's own box, and the toolbar
 * must sit inside the viewport. `Close` outside the border was the regression.
 */
async function expectPlacedInsideViewport(page: Page, toolbar: Locator): Promise<void> {
  const box = await toolbar.boundingBox();
  expect(box, 'toolbar has a layout box').not.toBeNull();
  if (box === null) return;

  const viewport = page.viewportSize();
  expect(viewport, 'viewport size is known').not.toBeNull();
  if (viewport === null) return;

  expect(box.x, 'toolbar left edge').toBeGreaterThanOrEqual(0);
  expect(box.y, 'toolbar top edge').toBeGreaterThanOrEqual(0);
  expect(box.x + box.width, 'toolbar right edge').toBeLessThanOrEqual(viewport.width);
  expect(box.y + box.height, 'toolbar bottom edge').toBeLessThanOrEqual(viewport.height);

  const controls = await toolbar.locator('button, a, input, select').all();
  let checked = 0;
  for (const control of controls) {
    if (!(await control.isVisible())) continue;
    const controlBox = await control.boundingBox();
    expect(controlBox, 'visible control has a layout box').not.toBeNull();
    if (controlBox === null) continue;
    const label = (await control.getAttribute('aria-label')) ?? (await control.textContent());
    expect(
      contains(box, controlBox),
      `control “${(label ?? '').trim()}” stays inside the toolbar box`,
    ).toBe(true);
    checked += 1;
  }
  // A mode that rendered no control would pass vacuously; every mode has at least
  // the close or cancel action.
  expect(checked, 'at least one control was checked').toBeGreaterThan(0);
}

for (const viewport of VIEWPORTS) {
  const name = `${viewport.width}x${viewport.height}`;

  test(`selection toolbar contains its controls at ${name}`, async ({ page }) => {
    const errors = trackPageErrors(page);
    await page.setViewportSize(viewport);
    await openStubReader(page);

    const toolbar = await openSelectionToolbar(page);
    await expectPlacedInsideViewport(page, toolbar);

    if (name === '1440x900' || name === '640x480') {
      // Playwright creates the parent directory for a screenshot path.
      await page.screenshot({ path: `.hallmark/selection/toolbar-${name}.png` });
    }

    // Note composer: the toolbar grows taller and must be re-measured.
    await toolbar.getByRole('button', { name: 'Note', exact: true }).click();
    await expect(toolbar.locator('textarea')).toBeVisible();
    await expectPlacedInsideViewport(page, toolbar);

    // Escape returns to the resting actions row.
    await page.keyboard.press('Escape');
    await expect(toolbar.getByRole('button', { name: 'Note', exact: true })).toBeVisible();

    // Cite composer: the widest and tallest mode.
    await toolbar.getByRole('button', { name: 'Cite passage', exact: true }).click();
    await expect(toolbar.getByRole('group', { name: 'Cite passage' })).toBeVisible();
    await expectPlacedInsideViewport(page, toolbar);

    expect(errors, `pageerror: ${errors.join(' | ')}`).toEqual([]);
  });
}
