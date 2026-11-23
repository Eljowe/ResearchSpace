import { expect, test, type Locator, type Page } from '@playwright/test';

/**
 * The library rail's project list (browser mode).
 *
 * Every project is a row carrying its own rename and archive icons, so the
 * whole workflow the top-bar chip also offers is reachable without opening a
 * menu. The test creates two projects, scopes the library to each, renames one
 * inline, archives it through the row confirm, restores it from the collapsed
 * disclosure, and walks the keyboard order with Escape cancelling a rename.
 */

function trackPageErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  return errors;
}

const FIRST = 'Atlas';
const SECOND = 'Beacon';
const RENAMED = 'Beacon Renamed';
const PAPERS = [
  'Sparse Routing in Transformer Language Models: An Empirical Study',
  'Attention Is All You Need',
];

async function createProject(rail: Locator, name: string): Promise<void> {
  await rail.getByRole('button', { name: 'New project', exact: true }).click();
  const form = rail.getByRole('form', { name: 'New project' });
  await form.getByRole('textbox', { name: 'New project' }).fill(name);
  await form.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(rail.getByRole('button', { name, exact: true })).toBeVisible();
}

async function addPaperToProject(page: Page, title: string, project: string): Promise<void> {
  await page.getByRole('button', { name: `Add ${title} to a project` }).click();
  await page
    .getByRole('menu', { name: 'Add to project' })
    .getByRole('menuitem', { name: new RegExp(`^${project}(\\s|$)`) })
    .click();
}

test('the project list scopes the library and edits rows inline', async ({ page }) => {
  // The config's dev server starts cold and Library is a lazy chunk.
  test.setTimeout(120_000);
  const errors = trackPageErrors(page);

  await page.goto('/#/');
  const rows = page.locator('tbody tr.library-row');
  await expect(rows.first()).toBeVisible({ timeout: 60_000 });

  const rail = page.getByRole('region', { name: 'Project' });
  const allProjects = rail.getByRole('button', { name: 'All projects', exact: true });
  await expect(allProjects).toBeVisible();
  await expect(allProjects).toHaveAttribute('aria-pressed', 'true');

  // Two projects, created from the rail's own "+ New project" row.
  await createProject(rail, FIRST);
  await expect(rail.getByRole('button', { name: FIRST, exact: true })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await createProject(rail, SECOND);
  await expect(rail.getByRole('button', { name: SECOND, exact: true })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  // A fresh project has no papers and scopes the table to nothing.
  await expect(page.getByText('No papers in “Beacon” yet.')).toBeVisible();
  await expect(rows).toHaveCount(0);

  // Back to everything, then file one paper into each project from its row.
  await allProjects.click();
  await expect(allProjects).toHaveAttribute('aria-pressed', 'true');
  await expect(rows).toHaveCount(6);
  await addPaperToProject(page, PAPERS[0] ?? '', FIRST);
  await addPaperToProject(page, PAPERS[1] ?? '', SECOND);

  // Each project shows exactly its own member; All projects restores six.
  await rail.getByRole('button', { name: FIRST, exact: true }).click();
  await expect(rail.getByRole('button', { name: FIRST, exact: true })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(rows).toHaveCount(1);
  await expect(page.getByRole('link', { name: PAPERS[0] })).toBeVisible();

  await rail.getByRole('button', { name: SECOND, exact: true }).click();
  await expect(rail.getByRole('button', { name: SECOND, exact: true })).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(rows).toHaveCount(1);
  await expect(page.getByRole('link', { name: PAPERS[1] })).toBeVisible();

  await allProjects.click();
  await expect(rows).toHaveCount(6);

  // Rename the active project with the row's pencil; Enter saves.
  await rail.getByRole('button', { name: SECOND, exact: true }).click();
  await rail.getByRole('button', { name: `Rename ${SECOND}`, exact: true }).click();
  const input = rail.getByRole('textbox', { name: `Rename ${SECOND}` });
  await expect(input).toBeFocused();
  await input.fill(RENAMED);
  await input.press('Enter');
  await expect(rail.getByRole('button', { name: RENAMED, exact: true })).toBeVisible();
  await expect(rail.getByRole('button', { name: SECOND, exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: `Project: ${RENAMED}` })).toBeVisible();

  // Archive from the row icon: one-line confirm, then the row leaves and the
  // active project falls back to All projects.
  await rail.getByRole('button', { name: `Archive ${RENAMED}`, exact: true }).click();
  const confirm = rail.getByRole('group', { name: `Archive ${RENAMED}` });
  await expect(confirm).toBeVisible();
  await expect(confirm).toContainText('Its papers stay in the library.');
  await confirm.getByRole('button', { name: 'Archive', exact: true }).click();
  await expect(rail.getByRole('button', { name: RENAMED, exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Project: All projects' })).toBeVisible();

  const archived = rail.locator('details.project-list__archived');
  await expect(archived).toBeVisible();
  await expect(archived.locator('summary')).toContainText('Archived (1)');
  await expect(archived.getByRole('group', { name: 'Archived projects' })).toBeHidden();
  await archived.locator('summary').click();
  await expect(archived.getByRole('group', { name: 'Archived projects' })).toBeVisible();
  await archived.getByRole('button', { name: `Restore ${RENAMED}`, exact: true }).click();
  await expect(rail.locator('details.project-list__archived')).toHaveCount(0);
  await expect(rail.getByRole('button', { name: RENAMED, exact: true })).toBeVisible();

  // Keyboard: from All projects, Tab reaches the first row and then its rename
  // icon; Escape closes the editor without changing the name.
  await allProjects.focus();
  await page.keyboard.press('Tab');
  await expect(rail.getByRole('button', { name: FIRST, exact: true })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(rail.getByRole('button', { name: `Rename ${FIRST}`, exact: true })).toBeFocused();
  await page.keyboard.press('Enter');
  const atlasInput = rail.getByRole('textbox', { name: `Rename ${FIRST}` });
  await expect(atlasInput).toBeFocused();
  await atlasInput.press('Escape');
  await expect(rail.getByRole('textbox', { name: `Rename ${FIRST}` })).toHaveCount(0);
  await expect(rail.getByRole('button', { name: FIRST, exact: true })).toBeVisible();

  expect(errors, `pageerror: ${errors.join(' | ')}`).toEqual([]);
});
