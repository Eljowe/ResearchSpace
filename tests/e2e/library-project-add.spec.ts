import { expect, test, type Page } from '@playwright/test';

/**
 * A library row files its paper into a project (TASKS M7-05).
 *
 * The row action is labelled by the paper ("Add <title> to a project") but shows
 * the fixed text "Add to project" while the table shows All projects, and "Add
 * to another project" once an active project scopes it. At the default 1280px
 * contract the pair of row buttons has to stay inside its Actions cell without
 * sideways scroll.
 *
 * The rail creates and activates a project; the rail then returns to All
 * projects, the row adds the paper once, and the second attempt is reported as
 * "Already in project" instead of duplicating the membership. Scoping to the
 * project shows the same row offering another project. With no project active,
 * the add-by-identifier form shows its "Add to" label and a target select that
 * starts on "No project".
 */

/** Collect uncaught page errors; the test asserts the list stayed empty. */
function trackPageErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  return errors;
}

const PROJECT = 'E2E Thesis';

test('a library row files its paper into a new project once', async ({ page }) => {
  // The config's dev server starts cold and Library is a lazy chunk.
  test.setTimeout(120_000);
  const errors = trackPageErrors(page);

  await page.goto('/#/');
  const row = page.locator('tbody tr.library-row').first();
  await expect(row).toBeVisible({ timeout: 60_000 });

  const trigger = row.getByRole('button', { name: /^Add .+ to a project$/ });
  await expect(trigger).toHaveText('Add to project');

  // The Actions cell must show its whole pair of buttons, not scroll sideways.
  const cell = row.locator('td.library-table__cell--metadata');
  const widths = await cell.evaluate((element) => ({
    scroll: element.scrollWidth,
    client: element.clientWidth,
  }));
  expect(widths.scroll, 'the actions cell scrolls sideways').toBeLessThanOrEqual(widths.client);

  // ... and the trigger sits inside the row's own box.
  const rowBox = await row.boundingBox();
  const triggerBox = await trigger.boundingBox();
  if (rowBox === null || triggerBox === null) {
    throw new Error('the row and its trigger need a bounding box');
  }
  expect(triggerBox.x).toBeGreaterThanOrEqual(rowBox.x - 1);
  expect(triggerBox.x + triggerBox.width).toBeLessThanOrEqual(rowBox.x + rowBox.width + 1);
  expect(triggerBox.y).toBeGreaterThanOrEqual(rowBox.y - 1);
  expect(triggerBox.y + triggerBox.height).toBeLessThanOrEqual(rowBox.y + rowBox.height + 1);

  // Creating from the rail activates the new project, which empties the list.
  const rail = page.getByRole('region', { name: 'Project' });
  await rail.getByRole('button', { name: 'New project', exact: true }).click();
  const form = rail.getByRole('form', { name: 'New project' });
  await form.getByRole('textbox', { name: 'New project' }).fill(PROJECT);
  await form.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(rail.getByRole('button', { name: PROJECT, exact: true })).toHaveAttribute(
    'aria-pressed',
    'true',
  );

  // Back to All projects so the seeded rows are on screen again.
  await rail.getByRole('button', { name: 'All projects', exact: true }).click();
  await expect(rail.getByRole('button', { name: 'All projects', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(row).toBeVisible();
  // Looked at from outside the project, the row adds to it.
  await expect(trigger).toHaveText('Add to project');

  await trigger.click();
  const menu = page.getByRole('menu', { name: 'Add to project' });
  await expect(menu).toBeVisible();

  // Regression: the menu used to render inside `.table-wrap`, which clipped it
  // so only its last item showed. It now portals to the body with fixed
  // positioning, so the panel and every item must sit fully in the viewport.
  const viewport = page.viewportSize();
  if (viewport === null) {
    throw new Error('the page needs a viewport size');
  }
  const panelBox = await menu.boundingBox();
  if (panelBox === null) {
    throw new Error('the open menu needs a bounding box');
  }
  expect(panelBox.y, 'the menu starts above the viewport').toBeGreaterThanOrEqual(0);
  expect(
    panelBox.y + panelBox.height,
    'the menu runs past the viewport bottom',
  ).toBeLessThanOrEqual(viewport.height);
  expect(panelBox.x, 'the menu starts left of the viewport').toBeGreaterThanOrEqual(0);
  expect(panelBox.x + panelBox.width, 'the menu runs past the viewport right').toBeLessThanOrEqual(
    viewport.width,
  );

  // Both items fit inside the panel itself: nothing is scrolled out of view.
  const panelMetrics = await menu.evaluate((element) => ({
    scroll: element.scrollHeight,
    client: element.clientHeight,
  }));
  expect(panelMetrics.scroll, 'the panel clips its items').toBeLessThanOrEqual(panelMetrics.client);

  const items = menu.getByRole('menuitem');
  await expect(items).toHaveCount(2);
  const firstItemBox = await items.first().boundingBox();
  if (firstItemBox === null) {
    throw new Error('the first menu item needs a bounding box');
  }
  expect(firstItemBox.y, 'the first menu item is cut off at the top').toBeGreaterThanOrEqual(
    panelBox.y,
  );
  await expect(menu.getByRole('menuitem', { name: PROJECT })).toBeVisible();
  await expect(menu.getByRole('menuitem', { name: 'New project…' })).toBeVisible();

  // The panel portal is the invariant: an ancestor with overflow:hidden can only
  // clip it if the panel is rendered inside that ancestor.
  expect(await menu.evaluate((element) => element.parentElement === document.body)).toBe(true);

  await menu.getByRole('menuitem', { name: PROJECT }).click();
  await expect(row.getByRole('status')).toHaveText(`Added to ${PROJECT}.`);

  // The same paper twice is a no-op, reported rather than duplicated.
  await trigger.click();
  await expect(menu).toBeVisible();
  await menu.getByRole('menuitem', { name: PROJECT }).click();
  await expect(row.getByRole('status')).toHaveText('Already in project.');

  // Inside the project the paper is already there, so the row offers another.
  await rail.getByRole('button', { name: PROJECT, exact: true }).click();
  await expect(row).toBeVisible();
  await expect(trigger).toHaveText('Add to another project');

  // The identifier form follows the active project, so return to All projects.
  await rail.getByRole('button', { name: 'All projects', exact: true }).click();

  // The add-by-identifier form offers the project as a filing target.
  const toolbar = page.locator('.library-toolbar');
  await expect(toolbar.getByText('Add to', { exact: true })).toBeVisible();
  const target = page.getByRole('combobox', { name: 'Project to add the paper to' });
  await expect(target).toBeVisible();
  await expect(target).toHaveValue('none');
  await expect(target.locator('option:checked')).toHaveText('No project');

  expect(errors, `pageerror: ${errors.join(' | ')}`).toEqual([]);
});
