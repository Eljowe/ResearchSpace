import { expect, test, type Page } from '@playwright/test';

/**
 * The paper card's summary, origin line and inline rename (TASKS M4-07).
 *
 * The browser-mode board is seeded by the in-memory repository: `board-src-001`
 * is the first library paper, and `src-001` carries an abstract and a URL
 * (`src/db/memory.ts`), so the card has a summary and an origin line to show.
 */

const CARD_ID = 'board-src-001';
const TITLE = 'Sparse Routing in Transformer Language Models: An Empirical Study';

function trackPageErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  return errors;
}

test('a paper card shows its summary, and renaming updates the title and origin line', async ({
  page,
}) => {
  // The board route is cold on the first navigation to the dev server.
  test.setTimeout(120_000);

  const errors = trackPageErrors(page);

  await page.goto('/#/board');
  await expect(page.locator('.board-flow')).toBeVisible();

  const card = page.locator(`.react-flow__node[data-id="${CARD_ID}"]`);
  await expect(card).toBeVisible();
  await expect(card.locator('.board-node__title')).toHaveText(TITLE);

  const summary = card.locator('.board-node__summary');
  await expect(summary).toBeVisible();
  await expect(summary).toContainText('Sparse routing reaches');

  // First rename: Enter commits the new name and the old one becomes the origin.
  const rename = card.locator('.board-node__rename-trigger');
  await expect(rename).toHaveAccessibleName(`Rename ${TITLE}`);
  await rename.click();

  const field = card.locator('.board-node__rename');
  await expect(field).toBeFocused();
  await field.fill('My routing notes');
  await page.keyboard.press('Enter');

  await expect(card.locator('.board-node__title')).toHaveText('My routing notes');
  await expect(card.locator('.board-node__origin')).toHaveText(`was: ${TITLE}`);
  await expect(field).toHaveCount(0);

  // Second rename: Escape restores the stored name and cancels the edit.
  await rename.click();
  await expect(field).toBeFocused();
  await field.fill('A name I do not want');
  await page.keyboard.press('Escape');

  await expect(card.locator('.board-node__title')).toHaveText('My routing notes');
  await expect(card.locator('.board-node__origin')).toHaveText(`was: ${TITLE}`);
  await expect(field).toHaveCount(0);

  expect(errors, `pageerror: ${errors.join(' | ')}`).toEqual([]);
});
