import { expect, test, type Locator, type Page } from '@playwright/test';

/**
 * Board dragging in browser mode (bug: "articles disappear while one is
 * dragged"). The other specs only check that nodes mount, so this drives the
 * real pointer: press on a card, move with the button held, and inspect the
 * canvas *mid-drag* before releasing.
 *
 * The regression is frame-dependent: React Flow drops a rebuilt node's
 * `measured` state (and therefore re-renders it with `visibility: hidden`)
 * until the next measurement. A single screenshot can land on a settled frame,
 * so the drag is slow and an in-page `requestAnimationFrame` sampler records
 * every frame; the assertions cover every sampled frame, not just the last.
 *
 * The whole tree is seeded by the in-memory repository (`defaultBoardNodes`:
 * `board-src-001..003` papers and `board-note-001`), so a fresh browser-mode
 * board always has four draggable cards.
 */

function trackPageErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  return errors;
}

interface FrameSample {
  total: number;
  /** Ids of nodes React Flow rendered with `visibility: hidden`. */
  hidden: string[];
  /** The dragged node's inline transform, to prove a frame is mid-drag. */
  dragged: string;
  viewport: string;
}

declare global {
  interface Window {
    __boardSamples?: FrameSample[];
    __boardSampling?: boolean;
  }
}

interface NodeProbe {
  connected: boolean;
  display: string;
  visibility: string;
  opacity: string;
  transform: string;
  rect: { x: number; y: number; width: number; height: number } | null;
}

async function probe(locator: Locator): Promise<NodeProbe> {
  return locator.evaluate((element: Element): NodeProbe => {
    const style = window.getComputedStyle(element);
    const rect = element.getBoundingClientRect();
    return {
      connected: element.isConnected,
      display: style.display,
      visibility: style.visibility,
      opacity: style.opacity,
      transform: (element as HTMLElement).style.transform,
      rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
    };
  });
}

function transformOf(locator: Locator): Promise<string> {
  return locator.evaluate((element: Element) => (element as HTMLElement).style.transform);
}

function viewportTransform(page: Page): Promise<string> {
  return page.locator('.react-flow__viewport').evaluate((element: Element) => {
    return (element as HTMLElement).style.transform;
  });
}

function hiddenCount(locator: Locator): Promise<number> {
  return locator.evaluateAll(
    (elements) =>
      elements.filter((element) => window.getComputedStyle(element).visibility === 'hidden').length,
  );
}

/** Sample every rendered frame so a transient hidden node cannot slip through. */
async function startFrameSampler(page: Page, draggedId: string): Promise<void> {
  await page.evaluate((id: string): void => {
    const samples: FrameSample[] = [];
    window.__boardSamples = samples;
    window.__boardSampling = true;

    const tick = (): void => {
      const nodes = Array.from(document.querySelectorAll<HTMLElement>('.react-flow__node'));
      const dragged = document.querySelector<HTMLElement>(`.react-flow__node[data-id="${id}"]`);
      samples.push({
        total: nodes.length,
        hidden: nodes
          .filter((node) => window.getComputedStyle(node).visibility === 'hidden')
          .map((node) => node.dataset.id ?? '?'),
        dragged: dragged?.style.transform ?? '',
        viewport:
          document.querySelector<HTMLElement>('.react-flow__viewport')?.style.transform ?? '',
      });
      if (window.__boardSampling === true) window.requestAnimationFrame(tick);
    };
    window.requestAnimationFrame(tick);
  }, draggedId);
}

async function stopFrameSampler(page: Page): Promise<FrameSample[]> {
  return page.evaluate((): FrameSample[] => {
    window.__boardSampling = false;
    return window.__boardSamples ?? [];
  });
}

function near(actual: number, expected: number, tolerance = 1.5): boolean {
  return Math.abs(actual - expected) <= tolerance;
}

test('dragging a card keeps the other cards visible and commits on release', async ({ page }) => {
  // The board route is a lazy chunk and this is the first board spec of the run,
  // so a cold Vite server can still be transforming it when the default 5 s
  // assertion budget expires. Give the initial paint room, as the reader and
  // settings specs do, and keep the rest of the test on normal budgets.
  test.setTimeout(120_000);
  const errors = trackPageErrors(page);

  await page.goto('/#/board');

  const nodes = page.locator('.react-flow__node');
  await expect(page.locator('.board-flow')).toBeVisible({ timeout: 60_000 });
  await expect(nodes.first()).toBeVisible();

  const before = await nodes.count();
  expect(before, 'seeded board should have several cards').toBeGreaterThan(1);

  // The first measurement happens after mount; only drag frames are asserted
  // below, so wait until every card has been measured and is visible.
  await expect.poll(() => hiddenCount(nodes), { timeout: 10_000 }).toBe(0);

  const dragged = page.locator('.react-flow__node[data-id="board-src-001"]');
  const other = page.locator('.react-flow__node[data-id="board-src-003"]');
  await expect(dragged).toBeVisible();
  await expect(other).toBeVisible();

  const startBox = await dragged.boundingBox();
  const otherStart = await probe(other);
  if (startBox === null || otherStart.rect === null) throw new Error('no card box to drag');

  const startTransform = await transformOf(dragged);
  const viewportStart = await viewportTransform(page);

  const startX = startBox.x + startBox.width / 2;
  const startY = startBox.y + startBox.height / 2;

  await startFrameSampler(page, 'board-src-001');
  await page.mouse.move(startX, startY);
  await page.mouse.down();
  // Slow movement: React Flow rebuilds the node on each pointer move, so 20
  // spaced moves produce many rendered drag frames to sample.
  for (let step = 1; step <= 20; step += 1) {
    await page.mouse.move(startX + step * 12, startY + step * 7);
    await page.waitForTimeout(30);
  }
  // Let the last move render before probing: this is the moment reported as broken.
  await page.waitForTimeout(80);

  const mid = {
    count: await nodes.count(),
    other: await probe(other),
    dragged: await probe(dragged),
    viewport: await viewportTransform(page),
  };

  const samples = await stopFrameSampler(page);
  await page.mouse.up();

  const after = await nodes.count();
  const otherAfter = await probe(other);
  const viewportAfter = await viewportTransform(page);

  // Mid-drag: every card stays mounted, styled visible and in place.
  expect(mid.count, 'cards mounted mid-drag').toBe(before);
  expect(mid.dragged.visibility, 'dragged card visibility').toBe('visible');
  expect(mid.other.connected, 'other card still in the DOM').toBe(true);
  expect(mid.other.display, 'other card display').not.toBe('none');
  expect(mid.other.visibility, 'other card visibility').toBe('visible');
  expect(mid.other.opacity, 'other card opacity').toBe('1');
  expect(mid.viewport, 'viewport must not move during a node drag').toBe(viewportStart);
  expect(mid.other.rect).not.toBeNull();
  if (mid.other.rect === null || otherStart.rect === null) throw new Error('no rect');
  expect(near(mid.other.rect.x, otherStart.rect.x), 'other card x mid-drag').toBe(true);
  expect(near(mid.other.rect.y, otherStart.rect.y), 'other card y mid-drag').toBe(true);

  // Frame sampling: the drag itself must have rendered frames to inspect, and
  // no frame may hide a card. This is the assertion the original bug fails.
  const moving = samples.filter(
    (sample) => sample.dragged !== '' && sample.dragged !== startTransform,
  );
  expect(moving.length, 'sampled frames while the card was moving').toBeGreaterThan(4);
  const broken = samples.filter((sample) => sample.hidden.length > 0);
  expect(broken, `frames hid cards mid-drag: ${JSON.stringify(broken.slice(0, 3))}`).toEqual([]);
  expect(
    samples.filter((sample) => sample.total !== before),
    'cards must stay mounted on every sampled frame',
  ).toEqual([]);
  expect(
    samples.filter((sample) => sample.viewport !== viewportStart),
    'viewport must not move on any sampled frame',
  ).toEqual([]);

  // Release: nothing disappears and the dragged card keeps the drop position.
  expect(after, 'cards mounted after release').toBe(before);
  expect(viewportAfter, 'viewport must not move on release').toBe(viewportStart);
  await expect(other).toBeVisible();
  expect(otherAfter.rect?.x).toBeCloseTo(otherStart.rect.x, 0);
  expect(otherAfter.rect?.y).toBeCloseTo(otherStart.rect.y, 0);

  const endTransform = await transformOf(dragged);
  const translate = (value: string): { x: number; y: number } => {
    const match = /translate\(([-\d.]+)px,\s*([-\d.]+)px\)/.exec(value);
    return match === null ? { x: 0, y: 0 } : { x: Number(match[1]), y: Number(match[2]) };
  };
  const delta = {
    x: translate(endTransform).x - translate(startTransform).x,
    y: translate(endTransform).y - translate(startTransform).y,
  };
  expect(delta.x, 'dragged card moved right and stayed there').toBeGreaterThan(100);
  expect(delta.y, 'dragged card moved down and stayed there').toBeGreaterThan(50);

  expect(errors, `pageerror: ${errors.join(' | ')}`).toEqual([]);
});
