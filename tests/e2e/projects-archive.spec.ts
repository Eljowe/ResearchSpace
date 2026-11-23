import { expect, test, type Page } from '@playwright/test';

/**
 * Archiving is reversible from the UI (TASKS M7-04 follow-up).
 *
 * A rail project row archives itself from its archive icon with an inline
 * confirm, then lists the project under the collapsed "Archived" disclosure
 * with a Restore action. Restoring puts it back in the list without
 * re-selecting it, and the disclosure leaves when nothing is archived.
 */

function trackPageErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  return errors;
}

async function createProject(page: Page, name: string): Promise<void> {
  await page.getByRole('button', { name: /^Project:/ }).click();
  await page.getByRole('button', { name: 'New project…' }).click();
  const form = page.getByRole('form', { name: 'New project' });
  await form.getByRole('textbox', { name: 'New project' }).fill(name);
  await form.getByRole('button', { name: 'Create', exact: true }).click();
}

test('archived projects are listed and can be restored', async ({ page }) => {
  const errors = trackPageErrors(page);

  await page.goto('/#/');
  await createProject(page, 'Thesis');

  const rail = page.getByRole('region', { name: 'Project' });
  const thesisRow = rail.getByRole('button', { name: 'Thesis', exact: true });
  await expect(thesisRow).toBeVisible();
  await expect(rail.getByRole('button', { name: 'Archive Thesis', exact: true })).toBeVisible();

  await rail.getByRole('button', { name: 'Archive Thesis', exact: true }).click();
  await rail
    .getByRole('group', { name: 'Archive Thesis' })
    .getByRole('button', { name: 'Archive', exact: true })
    .click();

  const disclosure = rail.locator('details.project-list__archived');
  await expect(disclosure).toBeVisible();
  await disclosure.locator('summary').click();
  const archived = disclosure.getByRole('group', { name: 'Archived projects' });
  await expect(archived).toBeVisible();
  await expect(archived.getByRole('button', { name: 'Restore Thesis' })).toBeVisible();
  await expect(thesisRow).toHaveCount(0);

  await archived.getByRole('button', { name: 'Restore Thesis' }).click();

  await expect(rail.locator('details.project-list__archived')).toHaveCount(0);
  await expect(thesisRow).toBeVisible();
  // Restoring does not re-activate the project.
  await expect(page.getByRole('button', { name: 'Project: All projects' })).toBeVisible();

  expect(errors, `pageerror: ${errors.join(' | ')}`).toEqual([]);
});
