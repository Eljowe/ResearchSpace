import { expect, test, type Page } from '@playwright/test';

/**
 * Project isolation in browser mode (TASKS M7-06).
 *
 * The browser store starts with no projects, so the test creates them through
 * the chip, files two seeded papers from their library rows, and checks the
 * scoped library list, "All projects" and the empty project state. The board and
 * search scoping are covered by the service integration tests; this is the UI
 * contract users actually touch.
 */

function trackPageErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  return errors;
}

const PAPERS = [
  'Attention Is All You Need',
  'Sparse Routing in Transformer Language Models: An Empirical Study',
];

async function createProject(page: Page, name: string): Promise<void> {
  await page.getByRole('button', { name: /^Project:/ }).click();
  await page.getByRole('button', { name: 'New project…' }).click();
  const form = page.getByRole('form', { name: 'New project' });
  await form.getByRole('textbox', { name: 'New project' }).fill(name);
  await form.getByRole('button', { name: 'Create', exact: true }).click();
}

async function chooseProject(page: Page, name: string): Promise<void> {
  await page.getByRole('button', { name: /^Project:/ }).click();
  await page
    .getByRole('listbox', { name: 'Projects' })
    .getByRole('option', { name: new RegExp(`^${name}`) })
    .click();
}

async function addPaperToActiveProject(page: Page, title: string, project: string): Promise<void> {
  await page.getByRole('button', { name: `Add ${title} to a project` }).click();
  await page.getByRole('menuitem', { name: new RegExp(`^${project}`) }).click();
}

test('projects scope the library and restore every paper on "All projects"', async ({ page }) => {
  const errors = trackPageErrors(page);

  await page.goto('/#/');

  await createProject(page, 'Thesis');
  await expect(page.getByText('This project has no papers yet')).toBeVisible();

  await chooseProject(page, 'All projects');
  for (const title of PAPERS) {
    await addPaperToActiveProject(page, title, 'Thesis');
  }

  await chooseProject(page, 'Thesis');
  await expect(page.locator('tbody tr.library-row')).toHaveCount(2);
  for (const title of PAPERS) {
    await expect(page.getByRole('link', { name: title })).toBeVisible();
  }

  await chooseProject(page, 'All projects');
  await expect(page.locator('tbody tr.library-row')).toHaveCount(6);

  await createProject(page, 'Grant');
  await expect(page.getByText('This project has no papers yet')).toBeVisible();
  await expect(page.locator('tbody tr.library-row')).toHaveCount(0);

  expect(errors, `pageerror: ${errors.join(' | ')}`).toEqual([]);
});
