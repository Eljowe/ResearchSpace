import { expect, test, type Page } from '@playwright/test';

// The first navigation transforms the lazy reader chunk (including pdf.js) on a
// cold Vite server; allow more than the default 30 s on this machine.
test.describe.configure({ timeout: 90_000 });

/**
 * The brief summary/claims split (TASKS M6-14).
 *
 * The separator under the summary carries the summary's own height, the pane
 * ABOVE it. The handle used to move the boundary against the pointer because a
 * horizontal handle always meant "the pane below"; these assertions pin the
 * corrected sense: dragging down grows the summary, ArrowDown steps it taller,
 * and the choice survives a reload. The offline stub brief keeps its summary
 * handle on screen at every width, so it is the fixture.
 */

const READER_URL = '/#/reader/src-001';

/** The key this split owns; the other reader keys are cleared with it. */
const HEAD_SPLIT_KEY = 'researchSpace.reader.briefHeadSplit.v1';
const PANE_STORAGE_KEY = 'researchSpace.reader.panes.v1';
const NOTES_OPEN_KEY = 'researchSpace.reader.notesOpen';
const BRIEF_SPLIT_KEY = 'researchSpace.reader.briefSplit.v1';
const RAIL_SPLIT_KEY = 'researchSpace.reader.railSplit.v2';

/** Collect uncaught page errors and console errors; the test asserts they stayed empty. */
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

async function clearReaderStorage(page: Page): Promise<void> {
  await page.evaluate(
    ([headSplit, panes, notesOpen, briefSplit, railSplit]) => {
      window.localStorage.removeItem(headSplit);
      window.localStorage.removeItem(panes);
      window.localStorage.removeItem(notesOpen);
      window.localStorage.removeItem(briefSplit);
      window.localStorage.removeItem(railSplit);
    },
    [HEAD_SPLIT_KEY, PANE_STORAGE_KEY, NOTES_OPEN_KEY, BRIEF_SPLIT_KEY, RAIL_SPLIT_KEY] as const,
  );
}

/** The summary block's rendered height, the value the separator carries. */
async function readHeadHeight(page: Page): Promise<number> {
  return page.locator('#reader-brief > .brief__head').evaluate((element) => {
    const height = element.getBoundingClientRect().height;
    if (height <= 0) throw new Error('the brief summary has no height');
    return height;
  });
}

/** Drag the summary separator by `deltaY` px with the pointer. */
async function dragSummary(page: Page, deltaY: number): Promise<void> {
  const handle = page.getByRole('separator', { name: 'Resize brief summary' });
  const box = await handle.boundingBox();
  expect(box, 'the brief summary handle has no box').not.toBeNull();
  if (box === null) return;

  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x, y + deltaY, { steps: 5 });
  await page.mouse.up();
  await settleLayout(page);
}

test('the brief summary split follows the pointer, steps and persists', async ({ page }) => {
  const errors = trackErrors(page);

  // A tall window leaves 24 px of movement inside the summary's range.
  await openReader(page, 1440, 1000);

  // Start from no stored choice: the summary keeps its natural height until the
  // first drag. A reload after clearing is what a fresh reader sees.
  await clearReaderStorage(page);
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-app-ready', 'true');
  await expect(page.locator('.reader-doc .doc__title')).toBeVisible();
  await settleLayout(page);

  const handle = page.getByRole('separator', { name: 'Resize brief summary' });
  await expect(handle).toBeVisible();
  await expect(handle).toHaveAttribute('aria-orientation', 'horizontal');
  await expect(handle).toHaveAttribute('aria-valuenow', /\d+/);

  const before = await readHeadHeight(page);
  expect(
    await page.evaluate((key) => window.localStorage.getItem(key), HEAD_SPLIT_KEY),
    'the summary stored a height before the first drag',
  ).toBeNull();

  // Down grows the summary: its value is the head's height, so the boundary
  // follows the pointer instead of running away from it.
  await dragSummary(page, 24);
  const draggedDown = await readHeadHeight(page);
  expect(
    Math.abs(draggedDown - before - 24),
    `dragging down moved the summary ${draggedDown - before} px`,
  ).toBeLessThanOrEqual(2);

  // Up reverses it.
  await dragSummary(page, -24);
  const draggedUp = await readHeadHeight(page);
  expect(
    Math.abs(draggedUp - before),
    `dragging up did not restore the summary (${before} -> ${draggedUp})`,
  ).toBeLessThanOrEqual(2);

  // ArrowDown moves the boundary down, so the summary grows by 16 px and
  // ArrowUp shrinks it back: the same boundary sense as the drag.
  await handle.focus();
  const beforeKey = await readHeadHeight(page);

  await page.keyboard.press('ArrowDown');
  await settleLayout(page);
  const down = await readHeadHeight(page);
  expect(
    Math.abs(down - beforeKey - 16),
    `ArrowDown changed the summary by ${down - beforeKey} px`,
  ).toBeLessThanOrEqual(1);

  await page.keyboard.press('ArrowUp');
  await settleLayout(page);
  const up = await readHeadHeight(page);
  expect(Math.abs(up - beforeKey), 'ArrowUp did not undo the 16 px step').toBeLessThanOrEqual(1);

  // The commit (keyboard or release) is what storage holds: one integer height.
  const stored = await page.evaluate((key) => window.localStorage.getItem(key), HEAD_SPLIT_KEY);
  const parsed: unknown = JSON.parse(stored ?? 'null');
  expect(parsed).toEqual({ head: expect.any(Number) });
  expect(Object.keys(parsed as Record<string, unknown>)).toEqual(['head']);
  const storedHead = (parsed as { head: number }).head;
  expect(storedHead, 'the stored summary height is not the committed one').toBe(Math.round(up));

  // A reload keeps the chosen height instead of falling back to natural.
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-app-ready', 'true');
  await expect(page.locator('.reader-doc .doc__title')).toBeVisible();
  await expect(page.getByRole('separator', { name: 'Resize brief summary' })).toBeVisible();
  await settleLayout(page);

  const reloaded = await readHeadHeight(page);
  expect(
    Math.abs(reloaded - up),
    `the summary height changed across the reload (${up} -> ${reloaded})`,
  ).toBeLessThanOrEqual(2);
  expect(reloaded, 'the summary did not take the stored height').toBeCloseTo(storedHead, 0);

  await clearReaderStorage(page);
  expect(errors, `page errors: ${errors.join(' | ')}`).toEqual([]);
});
