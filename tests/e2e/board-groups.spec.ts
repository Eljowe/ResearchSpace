import { expect, test, type Locator, type Page } from '@playwright/test';

/**
 * Group membership on the browser-mode board (TASKS M4-04).
 *
 * The seeded board has papers and a note but no group, so the spec creates one
 * from the Add menu first. It is moved to a free area before the interactions:
 * the browser board's default layout overlaps the viewport centre, and a group
 * frame sits behind every card.
 */

const PAPER = 'board-src-001';
const SECOND_PAPER = 'board-src-002';
const SECOND_TITLE = 'Attention Is All You Need';

function trackPageErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  return errors;
}

function groupNode(page: Page): Locator {
  return page.locator('.react-flow__node').filter({ has: page.locator('.board-node--group') });
}

/** A point inside the group frame that is not covered by another node or a control. */
async function freePointInsideGroup(page: Page, group: Locator): Promise<{ x: number; y: number }> {
  const box = await group.boundingBox();
  if (box === null) throw new Error('the group has no box');

  for (const fy of [0.55, 0.7, 0.85, 0.4, 0.95, 0.25]) {
    for (const fx of [0.15, 0.3, 0.5, 0.7, 0.85]) {
      const x = box.x + box.width * fx;
      const y = box.y + box.height * fy;
      const free = await page.evaluate(
        ({ pointX, pointY }: { pointX: number; pointY: number }): boolean => {
          const element = document.elementFromPoint(pointX, pointY);
          if (!(element instanceof Element)) return false;
          if (element.closest('button, a, input, textarea, select') !== null) return false;
          return element.closest('.board-node--group') !== null;
        },
        { pointX: x, pointY: y },
      );
      if (free) return { x, y };
    }
  }

  throw new Error('no free point inside the group frame');
}

/** Drag the whole group so its top-left lands near `target`. */
async function moveGroupNear(
  page: Page,
  group: Locator,
  target: { x: number; y: number },
): Promise<void> {
  const box = await group.boundingBox();
  if (box === null) throw new Error('the group has no box');
  const start = await freePointInsideGroup(page, group);
  const dx = target.x - box.x;
  const dy = target.y - box.y;

  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  for (let step = 1; step <= 10; step += 1) {
    await page.mouse.move(start.x + (dx * step) / 10, start.y + (dy * step) / 10);
    await page.waitForTimeout(24);
  }
  await page.mouse.up();
  await page.waitForTimeout(120);
}

/** A point on the card that is not covered by another node or a control. */
async function visiblePointOnCard(page: Page, card: Locator): Promise<{ x: number; y: number }> {
  const box = await card.boundingBox();
  const id = await card.getAttribute('data-id');
  if (box === null || id === null) throw new Error('the card has no box or id');

  for (const fy of [0.5, 0.65, 0.35, 0.8, 0.2]) {
    for (const fx of [0.5, 0.25, 0.75, 0.1, 0.9]) {
      const x = box.x + box.width * fx;
      const y = box.y + box.height * fy;
      const free = await page.evaluate(
        ({
          pointX,
          pointY,
          nodeId,
        }: {
          pointX: number;
          pointY: number;
          nodeId: string;
        }): boolean => {
          const element = document.elementFromPoint(pointX, pointY);
          if (!(element instanceof Element)) return false;
          if (element.closest('button, a, input, textarea, select') !== null) return false;
          return element.closest('.react-flow__node')?.getAttribute('data-id') === nodeId;
        },
        { pointX: x, pointY: y, nodeId: id },
      );
      if (free) return { x, y };
    }
  }

  throw new Error(`no visible point on card ${id}`);
}

/**
 * Press a visible part of the card and move to the target, leaving the button
 * down. Several spaced moves keep React Flow's drag frames stable enough to
 * inspect the drop highlight before release.
 */
async function beginCardDrag(
  page: Page,
  card: Locator,
  target: { x: number; y: number },
): Promise<void> {
  const start = await visiblePointOnCard(page, card);

  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  for (let step = 1; step <= 8; step += 1) {
    await page.mouse.move(
      start.x + ((target.x - start.x) * step) / 8,
      start.y + ((target.y - start.y) * step) / 8,
    );
    await page.waitForTimeout(35);
  }
  await page.waitForTimeout(80);
}

test('a card joins a group by drop, hides when collapsed and can leave again', async ({ page }) => {
  test.setTimeout(120_000);

  const errors = trackPageErrors(page);

  await page.goto('/#/board');
  await expect(page.locator('.board-flow')).toBeVisible();

  const paper = page.locator(`.react-flow__node[data-id="${PAPER}"]`);
  await expect(paper).toBeVisible();

  // The seeded board has no group; create one from the Add menu.
  if ((await groupNode(page).count()) === 0) {
    await page.getByRole('button', { name: 'Add', exact: true }).click();
    await page.getByRole('button', { name: /^Group/ }).click();
  }

  const group = groupNode(page).first();
  await expect(group).toBeVisible();
  await expect(group.locator('.board-node__meta')).toHaveText('0 cards');

  const canvas = await page.locator('.board-flow').boundingBox();
  const initialGroupBox = await group.boundingBox();
  if (canvas === null || initialGroupBox === null) {
    throw new Error('the board or group has no box');
  }
  await moveGroupNear(page, group, {
    x: canvas.x + canvas.width - initialGroupBox.width - 20,
    y: canvas.y + canvas.height - initialGroupBox.height - 20,
  });

  const groupBox = await group.boundingBox();
  if (groupBox === null) throw new Error('the moved group has no box');
  // Drop high in the frame: the card then sits above the group's foot buttons,
  // so `Hide contents` and `Add cards…` stay clickable.
  const dropPoint = { x: groupBox.x + groupBox.width * 0.4, y: groupBox.y + 100 };

  await beginCardDrag(page, paper, dropPoint);
  // While the pointer is inside the frame, the group shows its drop state.
  await expect(page.locator('.board-node--group--drop')).toBeVisible();
  await page.mouse.up();

  await expect(group.locator('.board-node__meta')).toHaveText('1 card');
  await expect(page.locator('.board-notice')).toContainText('Added to “Group”');
  await expect(paper.locator('.board-node__membership-name')).toHaveText('In “Group”');
  await expect(paper.getByRole('button', { name: 'Remove from group' })).toBeVisible();

  // Joining clamps the card so the frame really contains it (1px tolerance).
  const memberBox = await paper.boundingBox();
  const frameBox = await group.boundingBox();
  if (memberBox === null || frameBox === null) throw new Error('no membership box');
  expect(memberBox.x, 'card left edge inside the frame').toBeGreaterThanOrEqual(frameBox.x - 1);
  expect(memberBox.y, 'card top edge inside the frame').toBeGreaterThanOrEqual(frameBox.y - 1);
  expect(memberBox.x + memberBox.width, 'card right edge inside the frame').toBeLessThanOrEqual(
    frameBox.x + frameBox.width + 1,
  );
  expect(memberBox.y + memberBox.height, 'card bottom edge inside the frame').toBeLessThanOrEqual(
    frameBox.y + frameBox.height + 1,
  );

  // Collapsing hides the child; expanding brings it back.
  await group.getByRole('button', { name: 'Hide contents' }).click();
  await expect(group.locator('.board-node__meta')).toHaveText('1 hidden');
  await expect(page.locator(`.react-flow__node[data-id="${PAPER}"]`)).toHaveCount(0);

  await group.getByRole('button', { name: 'Show contents' }).click();
  await expect(page.locator(`.react-flow__node[data-id="${PAPER}"]`)).toBeVisible();
  await expect(group.locator('.board-node__meta')).toHaveText('1 card');

  // The keyboard path: open the picker, search and add a second card.
  await group.getByRole('button', { name: /^Add cards/ }).click();
  const picker = group.locator('.board-group__picker');
  await expect(picker).toBeVisible();
  await picker.getByRole('searchbox').fill('Attention');
  const secondRow = picker.locator('.board-group__row').filter({ hasText: SECOND_TITLE });
  await secondRow.getByRole('button', { name: /^Add / }).click();

  await expect(group.locator('.board-node__meta')).toHaveText('2 cards');
  const second = page.locator(`.react-flow__node[data-id="${SECOND_PAPER}"]`);
  await expect(second.locator('.board-node__membership-name')).toHaveText('In “Group”');
  await group.getByRole('button', { name: 'Done' }).click();

  // Dropping outside every group clears the parent again.
  await beginCardDrag(page, paper, { x: canvas.x + 40, y: canvas.y + 40 });
  await page.mouse.up();
  await expect(group.locator('.board-node__meta')).toHaveText('1 card');
  await expect(paper.locator('.board-node__membership')).toHaveCount(0);

  // `Remove from group` is the reversible, keyboard-reachable way out.
  await second.getByRole('button', { name: 'Remove from group' }).click();
  await expect(group.locator('.board-node__meta')).toHaveText('0 cards');
  await expect(second.locator('.board-node__membership')).toHaveCount(0);

  expect(errors, `pageerror: ${errors.join(' | ')}`).toEqual([]);
});
