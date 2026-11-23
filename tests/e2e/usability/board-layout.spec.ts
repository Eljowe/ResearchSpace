import { expect, test, type Page } from '@playwright/test';

// The board route is a lazy chunk and the fit waits for the first node
// measurement; a cold Vite server can need more than the default 30 s.
test.describe.configure({ timeout: 90_000 });

/**
 * Board layout guard (TASKS responsive-layout).
 *
 * The canvas used to fit the whole seed board into any window, so a short one
 * rendered every card at a ~13 px label. The fit now has a zoom floor
 * (`BOARD_FIT_MIN_ZOOM` in `src/features/board/boardModel.ts`), which keeps a
 * card title at 9 px or more instead of showing everything at an unreadable
 * size; the rest of the board is a pan away. The header popover and the
 * relation menu keep their own scrollport and stay inside the window.
 *
 * The 0.65 floor and the 9 px title floor restate the app constants on
 * purpose; Playwright cannot import TS app modules, so a change to one without
 * the other fails here.
 */

const BOARD_URL = '/#/board';
const SHOT_DIR = '.hallmark/board';

/** The seeded paper card the browser repository always places on the board. */
const SEED_NODE = '.react-flow__node[data-id="board-src-001"]';

const FIT_MIN_ZOOM = 0.65;
/** A card title is 14 px; the fit must keep it above this effective size. */
const TITLE_MIN_EFFECTIVE = 9;
/** The canvas must keep a usable box even when the head wraps. */
const FLOW_MIN_HEIGHT = 200;
/** A rendered card is never a label sliver. */
const CARD_MIN_HEIGHT = 40;
/** The card's own width, in layout pixels, before the zoom is applied. */
const CARD_MIN_LAYOUT_WIDTH = 180;

const VIEWPORTS: readonly { width: number; height: number; shell: string }[] = [
  { width: 640, height: 480, shell: 'tight' },
  { width: 800, height: 900, shell: 'narrow' },
  { width: 960, height: 540, shell: 'compact' },
  { width: 1280, height: 800, shell: 'full' },
  { width: 1440, height: 900, shell: 'full' },
];

function trackPageErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  return errors;
}

/** Two animation frames: the fit and the resize observers have settled. */
async function settleLayout(page: Page): Promise<void> {
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      }),
  );
}

async function openBoard(page: Page, width: number, height: number): Promise<void> {
  await page.setViewportSize({ width, height });
  await page.goto(BOARD_URL);
  await expect(page.locator('html')).toHaveAttribute('data-app-ready', 'true');
  await expect(page.locator('.board-flow')).toBeVisible();
  await expect(page.locator(SEED_NODE)).toBeVisible();
  await settleLayout(page);
}

interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

async function boxOf(page: Page, selector: string): Promise<Rect | null> {
  return page.evaluate((target) => {
    const element = document.querySelector<HTMLElement>(target);
    if (element === null) return null;
    const rect = element.getBoundingClientRect();
    return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
  }, selector);
}

/** The viewport scale React Flow currently applies to the canvas. */
async function boardZoom(page: Page): Promise<number> {
  return page.evaluate(() => {
    const viewport = document.querySelector('.react-flow__viewport');
    if (viewport === null) return 0;
    const transform = getComputedStyle(viewport).transform;
    const matrix = transform.match(/matrix\(([^)]+)\)/);
    if (matrix === null) return 1;
    const first = matrix[1]?.split(',')[0];
    return first === undefined ? 1 : Number(first);
  });
}

async function expectDocumentFits(page: Page, where: string): Promise<void> {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow, `the document scrolls sideways at ${where}`).toBeLessThanOrEqual(1);
}

for (const { width, height, shell } of VIEWPORTS) {
  test(`board stays readable at ${width}x${height}`, async ({ page }) => {
    const errors = trackPageErrors(page);
    const where = `${width}x${height} (${shell})`;

    await openBoard(page, width, height);
    await expectDocumentFits(page, where);

    const innerWidth = await page.evaluate(() => window.innerWidth);
    const innerHeight = await page.evaluate(() => window.innerHeight);

    // The canvas keeps a real box: the head wrapping must not eat it.
    const flow = await boxOf(page, '.board-flow');
    expect(flow, `the canvas has no box at ${where}`).not.toBeNull();
    expect(flow?.width ?? 0, `the canvas has no width at ${where}`).toBeGreaterThan(0);
    expect(
      flow?.height ?? 0,
      `the canvas fell under ${FLOW_MIN_HEIGHT}px at ${where}`,
    ).toBeGreaterThanOrEqual(FLOW_MIN_HEIGHT);

    // The fit floor keeps the board legible instead of shrinking everything.
    const zoom = await boardZoom(page);
    expect(zoom, `the fit zoomed past its floor at ${where}`).toBeGreaterThanOrEqual(
      FIT_MIN_ZOOM - 0.005,
    );

    // The seeded card is a real card, not a label sliver, and its title is
    // still type rather than a grey line.
    const card = await page.evaluate((selector) => {
      const node = document.querySelector<HTMLElement>(selector);
      if (node === null) return null;
      const frame = node.querySelector<HTMLElement>('.board-node');
      const title = node.querySelector<HTMLElement>('.board-node__title');
      if (frame === null || title === null) return null;
      const rect = node.getBoundingClientRect();
      const titleBox = title.getBoundingClientRect();
      return {
        renderedHeight: rect.height,
        renderedWidth: rect.width,
        layoutWidth: frame.offsetWidth,
        titleFont: Number.parseFloat(getComputedStyle(title).fontSize),
        titleHeight: titleBox.height,
      };
    }, SEED_NODE);

    expect(card, `the seeded card has no frame at ${where}`).not.toBeNull();
    expect(
      card?.renderedHeight ?? 0,
      `the card is a ${card?.renderedHeight.toFixed(0) ?? 0}px sliver at ${where}`,
    ).toBeGreaterThanOrEqual(CARD_MIN_HEIGHT);
    expect(
      card?.layoutWidth ?? 0,
      `the card is under its ${CARD_MIN_LAYOUT_WIDTH}px width floor at ${where}`,
    ).toBeGreaterThanOrEqual(CARD_MIN_LAYOUT_WIDTH);
    expect(
      (card?.titleFont ?? 0) * zoom,
      `the card title is ${(card?.titleFont ?? 0) * zoom}px on screen at ${where}`,
    ).toBeGreaterThanOrEqual(TITLE_MIN_EFFECTIVE);
    // Two lines at most: the title never reaches the foot.
    expect(
      card?.titleHeight ?? 0,
      `the title outgrew its two lines at ${where}`,
    ).toBeLessThanOrEqual((card?.titleFont ?? 14) * 1.35 * 2 + 2);

    // The head's actions are reachable at every size and inside the window.
    const headButtons = page.locator('.page__actions button');
    const buttonCount = await headButtons.count();
    expect(buttonCount, `the page head has no actions at ${where}`).toBeGreaterThan(0);
    for (let index = 0; index < buttonCount; index += 1) {
      const box = await headButtons.nth(index).boundingBox();
      expect(box, `head action ${index} has no box at ${where}`).not.toBeNull();
      expect(box?.x ?? -1, `head action ${index} is clipped at ${where}`).toBeGreaterThanOrEqual(
        -1,
      );
      expect(
        box?.y ?? -1,
        `head action ${index} is off the top at ${where}`,
      ).toBeGreaterThanOrEqual(-1);
      expect(
        (box?.x ?? 0) + (box?.width ?? 0),
        `head action ${index} is off the right at ${where}`,
      ).toBeLessThanOrEqual(innerWidth + 1);
      expect(
        (box?.y ?? 0) + (box?.height ?? 0),
        `head action ${index} is below the window at ${where}`,
      ).toBeLessThanOrEqual(innerHeight + 1);
    }

    // The Add popover opens inside the window and scrolls its own overflow.
    await page.getByRole('button', { name: 'Add', exact: true }).click();
    const menu = page.locator('.board-add__menu');
    await expect(menu).toBeVisible();
    await settleLayout(page);

    const menuBox = await menu.boundingBox();
    expect(menuBox, `the Add menu has no box at ${where}`).not.toBeNull();
    expect(
      menuBox?.x ?? -1,
      `the Add menu is clipped on the left at ${where}`,
    ).toBeGreaterThanOrEqual(-1);
    expect(
      menuBox?.y ?? -1,
      `the Add menu is clipped at the top at ${where}`,
    ).toBeGreaterThanOrEqual(-1);
    expect(
      (menuBox?.x ?? 0) + (menuBox?.width ?? 0),
      `the Add menu is clipped on the right at ${where}`,
    ).toBeLessThanOrEqual(innerWidth + 1);
    expect(
      (menuBox?.y ?? 0) + (menuBox?.height ?? 0),
      `the Add menu runs off the bottom at ${where}`,
    ).toBeLessThanOrEqual(innerHeight + 1);

    const menuStyle = await menu.evaluate((element) => {
      const style = getComputedStyle(element);
      return { overflowY: style.overflowY, maxHeight: style.maxHeight };
    });
    expect(menuStyle.overflowY, `the Add menu has no scrollport at ${where}`).toBe('auto');
    expect(menuStyle.maxHeight, `the Add menu is unbounded at ${where}`).not.toBe('none');

    // The library picker is the taller panel: it is the one that used to run
    // past the window on a 480px-tall screen.
    await page.getByRole('button', { name: /^Paper/ }).click();
    const picker = page.locator('.board-add__menu--picker');
    await expect(picker).toBeVisible();
    await settleLayout(page);

    const pickerBox = await picker.boundingBox();
    expect(pickerBox, `the paper picker has no box at ${where}`).not.toBeNull();
    expect(
      pickerBox?.x ?? -1,
      `the picker is clipped on the left at ${where}`,
    ).toBeGreaterThanOrEqual(-1);
    expect(
      (pickerBox?.x ?? 0) + (pickerBox?.width ?? 0),
      `the picker is clipped on the right at ${where}`,
    ).toBeLessThanOrEqual(innerWidth + 1);
    expect(
      (pickerBox?.y ?? 0) + (pickerBox?.height ?? 0),
      `the picker runs off the bottom at ${where}`,
    ).toBeLessThanOrEqual(innerHeight + 1);

    const pickerStyle = await picker.evaluate((element) => {
      const style = getComputedStyle(element);
      return { overflowY: style.overflowY, maxHeight: style.maxHeight };
    });
    expect(pickerStyle.overflowY, `the picker has no scrollport at ${where}`).toBe('auto');
    expect(pickerStyle.maxHeight, `the picker is unbounded at ${where}`).not.toBe('none');

    await page.keyboard.press('Escape');

    expect(errors, `page errors at ${where}: ${errors.join(' | ')}`).toEqual([]);
  });
}

test('a low relation label opens its menu upward at 640x480', async ({ page }) => {
  test.setTimeout(90_000);
  const errors = trackPageErrors(page);
  const where = '640x480 after a pan';

  await openBoard(page, 640, 480);

  // Drag the pane down so the lowest label sits near the canvas bottom, which
  // is where the menu below it used to be clipped by `.board__canvas`.
  await page.mouse.move(320, 190);
  await page.mouse.down();
  await page.mouse.move(320, 300, { steps: 8 });
  await page.mouse.up();
  await settleLayout(page);

  const canvas = await boxOf(page, '.board__canvas');
  expect(canvas, `the canvas has no box at ${where}`).not.toBeNull();
  const canvasBottom = (canvas?.y ?? 0) + (canvas?.height ?? 0);

  const labels = page.locator('.board-edge__label');
  const labelCount = await labels.count();
  expect(labelCount, `the seeded relations are missing at ${where}`).toBeGreaterThan(0);

  // Pick the label nearest the canvas bottom by measurement, not DOM order; a
  // label still well above the bottom would not exercise the flip.
  const lowestIndex = await page.evaluate(() => {
    const nodes = Array.from(document.querySelectorAll<HTMLElement>('.board-edge__label'));
    let index = -1;
    let bottom = Number.NEGATIVE_INFINITY;
    nodes.forEach((node, position) => {
      const rect = node.getBoundingClientRect();
      if (rect.bottom > bottom) {
        bottom = rect.bottom;
        index = position;
      }
    });
    return index;
  });
  expect(lowestIndex, `no relation label to open at ${where}`).toBeGreaterThanOrEqual(0);

  const lowest = labels.nth(lowestIndex);
  const labelBox = await lowest.boundingBox();
  expect(labelBox, `the lowest relation label has no box at ${where}`).not.toBeNull();
  expect(
    (labelBox?.y ?? 0) + (labelBox?.height ?? 0),
    `the lowest label is not near the canvas bottom at ${where}`,
  ).toBeGreaterThan(canvasBottom - 120);

  await lowest.click({ force: true });
  const menu = page.locator('.board-edge__menu');
  await expect(menu).toBeVisible();
  await settleLayout(page);

  const menuBox = await menu.boundingBox();
  expect(menuBox, `the relation menu has no box at ${where}`).not.toBeNull();
  expect(
    menuBox?.x ?? -1,
    `the relation menu is clipped at the canvas left at ${where}`,
  ).toBeGreaterThanOrEqual((canvas?.x ?? 0) - 1);
  expect(
    (menuBox?.x ?? 0) + (menuBox?.width ?? 0),
    `the relation menu is clipped at the canvas right at ${where}`,
  ).toBeLessThanOrEqual((canvas?.x ?? 0) + (canvas?.width ?? 0) + 1);
  expect(
    menuBox?.y ?? -1,
    `the relation menu is clipped at the canvas top at ${where}`,
  ).toBeGreaterThanOrEqual((canvas?.y ?? 0) - 1);
  expect(
    (menuBox?.y ?? 0) + (menuBox?.height ?? 0),
    `the relation menu is clipped at the canvas bottom at ${where}`,
  ).toBeLessThanOrEqual(canvasBottom + 1);

  // When it opens upward it must clear the label; opened downward it must sit
  // below it. Either way the canvas checks above are what the regression broke.
  const flipped = await menu.evaluate((element) =>
    element.classList.contains('board-edge__menu--above'),
  );
  if (flipped) {
    expect(
      (menuBox?.y ?? 0) + (menuBox?.height ?? 0),
      `the flipped relation menu overlaps its label at ${where}`,
    ).toBeLessThanOrEqual((labelBox?.y ?? 0) + 1);
  } else {
    expect(
      menuBox?.y ?? -1,
      `the relation menu overlaps its label at ${where}`,
    ).toBeGreaterThanOrEqual((labelBox?.y ?? 0) + (labelBox?.height ?? 0) - 1);
  }

  const style = await menu.evaluate((element) => getComputedStyle(element).overflowY);
  expect(style, `the relation menu has no scrollport at ${where}`).toBe('auto');

  await page.keyboard.press('Escape');
  expect(errors, `page errors at ${where}: ${errors.join(' | ')}`).toEqual([]);
});

test('board screenshots at the reported sizes', async ({ page }) => {
  test.setTimeout(120_000);

  const shots: readonly { width: number; height: number; name: string }[] = [
    { width: 640, height: 480, name: 'board-640x480.png' },
    { width: 960, height: 540, name: 'board-960x540.png' },
    { width: 1440, height: 900, name: 'board-1440x900.png' },
  ];

  for (const shot of shots) {
    await openBoard(page, shot.width, shot.height);

    // A hash-only `goto` to the route already open is a same-document
    // navigation, so the previous fit would survive into this shot. Reload to
    // start every size from a fresh document and a fresh fit.
    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('data-app-ready', 'true');
    await expect(page.locator(SEED_NODE)).toBeVisible();
    await settleLayout(page);
    await page.evaluate(async () => {
      await document.fonts.ready;
    });

    await page.screenshot({ path: `${SHOT_DIR}/${shot.name}`, animations: 'disabled' });
  }
});
