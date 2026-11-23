import { expect, test, type Locator, type Page } from '@playwright/test';

// The first navigation transforms the lazy notes route chunk on a cold Vite
// server; allow more than the default 30 s on this machine.
test.describe.configure({ timeout: 90_000 });

/**
 * Notes layout guard (TASKS responsive-layout).
 *
 * Below 900 px the note list is a drawer: the toggle exists only there, the
 * list starts closed, and opening it must leave the editor a usable floor
 * without covering its tools (Cite, the save state). At 900 and above the list
 * is a column and the toggle is not rendered at all. The page must never
 * scroll sideways at any supported width.
 *
 * The 900 boundary restates `src/lib/layout/breakpoints.ts`
 * (`SHELL_BREAKPOINTS.compact`); Playwright cannot import app modules.
 */

const NOTES_URL = '/#/notes';
const SHOT_DIR = '.hallmark/notes';

/** The editor's floor while the drawer is open, in px. */
const EDITOR_FLOOR = 320;

const VIEWPORTS: readonly {
  width: number;
  height: number;
  shell: 'tight' | 'narrow' | 'compact' | 'full';
  drawer: boolean;
}[] = [
  { width: 640, height: 480, shell: 'tight', drawer: true },
  { width: 720, height: 720, shell: 'narrow', drawer: true },
  { width: 800, height: 900, shell: 'narrow', drawer: true },
  { width: 900, height: 700, shell: 'compact', drawer: false },
  { width: 1024, height: 768, shell: 'compact', drawer: false },
  { width: 1440, height: 900, shell: 'full', drawer: false },
];

async function openNotes(page: Page, width: number, height: number, shell: string): Promise<void> {
  await page.setViewportSize({ width, height });
  await page.goto(NOTES_URL);
  await expect(page.locator('html')).toHaveAttribute('data-app-ready', 'true');
  await expect(page.locator('html')).toHaveAttribute('data-shell', shell);
  await expect(page.getByRole('region', { name: 'Note editor' })).toBeVisible();
  // The seed puts two notes in the browser repository, so the editor is the
  // real one rather than the empty state.
  await expect(page.locator('.note-editor')).toBeVisible();
}

/** The whole document must never scroll sideways. */
async function expectDocumentFits(page: Page, where: string): Promise<void> {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow, `the document scrolls sideways at ${where}`).toBeLessThanOrEqual(1);
}

/**
 * A control must be rendered inside the viewport and not covered by another
 * layer: the element at its centre must be the control itself or a child.
 */
async function expectVisibleAndUncovered(
  page: Page,
  target: Locator,
  label: string,
  where: string,
): Promise<void> {
  await expect(target, `${label} is missing at ${where}`).toBeVisible();

  const box = await target.boundingBox();
  expect(box, `${label} has no box at ${where}`).not.toBeNull();
  const viewport = await page.evaluate(() => window.innerWidth);
  expect(box?.x ?? -1, `${label} is clipped on the left at ${where}`).toBeGreaterThanOrEqual(-1);
  expect(
    (box?.x ?? 0) + (box?.width ?? 0),
    `${label} is clipped on the right at ${where}`,
  ).toBeLessThanOrEqual(viewport + 1);

  const covered = await target.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
    return hit === null || !(element === hit || element.contains(hit));
  });
  expect(covered, `${label} is covered by another layer at ${where}`).toBe(false);
}

async function settleLayout(page: Page): Promise<void> {
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      }),
  );
}

function listToggle(page: Page): Locator {
  return page.getByRole('button', { name: 'Notes list', exact: true });
}

for (const { width, height, shell, drawer } of VIEWPORTS) {
  test(`notes layout at ${width}x${height} (${shell})`, async ({ page }) => {
    const where = `${width}x${height} (${shell})`;
    await openNotes(page, width, height, shell);
    await expectDocumentFits(page, where);

    const list = page.locator('#notes-list');
    const editor = page.getByRole('region', { name: 'Note editor' });

    if (!drawer) {
      // At 900 and above the list is a column; the narrow toggle is not
      // rendered rather than hidden, so nothing focusable remains off screen.
      await expect(list).toBeVisible();
      await expect(listToggle(page)).toHaveCount(0);

      const listBox = await list.boundingBox();
      expect(listBox?.width ?? 0, `the note list is crushed at ${where}`).toBeGreaterThanOrEqual(
        200,
      );
      const editorBox = await editor.boundingBox();
      expect(editorBox?.width ?? 0, `the editor lost its floor at ${where}`).toBeGreaterThanOrEqual(
        EDITOR_FLOOR,
      );

      await expectVisibleAndUncovered(
        page,
        page.getByRole('button', { name: 'Cite', exact: true }),
        'the Cite button',
        where,
      );
      await expectVisibleAndUncovered(
        page,
        page.locator('.notes__save-state'),
        'the save state',
        where,
      );
      return;
    }

    // Below 900 the list starts closed: the toggle exists and controls it.
    const toggle = listToggle(page);
    await expect(toggle).toHaveCount(1);
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(toggle).toHaveAttribute('aria-controls', 'notes-list');
    await expect(list).toBeHidden();

    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await expect(list).toBeVisible();
    await settleLayout(page);

    const listBox = await list.boundingBox();
    const editorBox = await editor.boundingBox();
    expect(listBox, `the drawer has no box at ${where}`).not.toBeNull();
    expect(editorBox, `the editor has no box at ${where}`).not.toBeNull();
    expect(
      editorBox?.width ?? 0,
      `the editor fell under its ${EDITOR_FLOOR}px floor with the drawer open at ${where}`,
    ).toBeGreaterThanOrEqual(EDITOR_FLOOR);
    expect(editorBox?.x ?? 0, `the drawer covers the editor at ${where}`).toBeGreaterThanOrEqual(
      (listBox?.x ?? 0) + (listBox?.width ?? 0) - 1,
    );

    // The tools sit in the editor head and bar; the drawer must not slide over
    // them, or the note cannot be cited or saved on a small window.
    await expectVisibleAndUncovered(
      page,
      page.getByRole('button', { name: 'Cite', exact: true }),
      'the Cite button',
      where,
    );
    await expectVisibleAndUncovered(
      page,
      page.locator('.notes__save-state'),
      'the save state',
      where,
    );

    // Choosing a note reveals it: the drawer closes.
    const secondNote = page.locator('.notes__list .note-item').nth(1);
    await expect(secondNote).toBeVisible();
    await secondNote.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(list).toBeHidden();

    // Escape closes the drawer too.
    await toggle.click();
    await expect(list).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await expect(list).toBeHidden();

    await expectDocumentFits(page, `${where} after closing the drawer`);
  });
}

test('a note saves from the editor at 1440x900', async ({ page }) => {
  await openNotes(page, 1440, 900, 'full');

  await page.getByRole('button', { name: 'New', exact: true }).click();
  await expect(page.locator('.note-editor')).toBeVisible();

  await page.getByLabel('Note title').fill('Layout check note');
  const status = page.locator('.notes__save-state');
  await expect(status).toHaveText('Unsaved changes');

  await page.getByLabel('Note body, Markdown').fill('Written while checking the notes layout.');
  // The autosave debounce is 800 ms, then the saved flash; the resting label
  // and the flash both start with "Saved".
  await expect(status).toHaveText(/^Saved/, { timeout: 10_000 });
  await expect(page.locator('.note-item--active')).toContainText('Layout check note');
});

test('notes screenshots at the reported sizes', async ({ page }) => {
  const shots: readonly { width: number; height: number; name: string }[] = [
    { width: 640, height: 480, name: 'notes-640x480.png' },
    { width: 900, height: 700, name: 'notes-900x700.png' },
  ];

  for (const shot of shots) {
    await openNotes(page, shot.width, shot.height, shot.width >= 900 ? 'compact' : 'tight');
    await page.evaluate(async () => {
      await document.fonts.ready;
    });
    await page.screenshot({ path: `${SHOT_DIR}/${shot.name}`, animations: 'disabled' });

    if (shot.width < 900) {
      // Below 900 the drawer is the interesting state; shoot it open too.
      await listToggle(page).click();
      await expect(page.locator('#notes-list')).toBeVisible();
      await settleLayout(page);
      await page.screenshot({
        path: `${SHOT_DIR}/${shot.name.replace('.png', '-drawer.png')}`,
        animations: 'disabled',
      });
    }
  }
});
