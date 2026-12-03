import { expect, test, type Page } from '@playwright/test';

/**
 * Metadata editor containment at the app's real window widths.
 *
 * At 1100 and 1440 the inspector is not the third column: it sits under the
 * list, and a long title, author list or DOI used to make the page taller than
 * the window, with Save far below the fold. The fix bounds the panel to the
 * viewport, scrolls it on its own, pins the action row, and clamps the paper
 * title. The list must stay the page the library opens on; the panel moves only
 * once the user edits it.
 */

const PAPER_TITLE =
  'Switch Transformers: Scaling to Trillion Parameter Models with Simple and Efficient Sparsity';
const WIDE_TITLE = 'Long title '.repeat(30).slice(0, 300);
const WIDE_DOI = `10.1000/${'a'.repeat(192)}`;

function trackPageErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  return errors;
}

async function openEditor(page: Page, width: number, height: number): Promise<void> {
  await page.setViewportSize({ width, height });
  await page.goto('/#/library');

  // The list is the primary content on load; the inspector follows it.
  await expect(page.locator('tbody tr.library-row').first()).toBeVisible();
  await expect(page.locator('tbody tr.library-row').first()).toBeInViewport();

  const row = page.locator('tbody tr.library-row').filter({ hasText: PAPER_TITLE });
  await row.getByRole('button', { name: 'Edit metadata' }).click();

  const inspector = page.locator('.library-inspector');
  await expect(inspector).toBeVisible();
  // Under 1800px the panel lives beneath the list, so opening the editor means
  // bringing it into view once. Everything after that stays inside the panel.
  await inspector.evaluate((element) => element.scrollIntoView({ block: 'start' }));
}

interface Containment {
  documentOverflow: number;
  inspectorOverflow: number;
  formOverflow: number;
  inspectorHeight: number;
  inspectorClientHeight: number;
  inspectorScrollHeight: number;
  viewportHeight: number;
}

async function containment(page: Page): Promise<Containment> {
  return page.evaluate(() => {
    const documentElement = document.documentElement;
    const inspector = document.querySelector('.library-inspector');
    const form = document.querySelector('.library-inspector .metadata-form');
    if (inspector === null || form === null) {
      throw new Error('the metadata inspector is not open');
    }
    return {
      documentOverflow: documentElement.scrollWidth - documentElement.clientWidth,
      inspectorOverflow: inspector.scrollWidth - inspector.clientWidth,
      formOverflow: form.scrollWidth - form.clientWidth,
      inspectorHeight: inspector.getBoundingClientRect().height,
      inspectorClientHeight: inspector.clientHeight,
      inspectorScrollHeight: inspector.scrollHeight,
      viewportHeight: documentElement.clientHeight,
    };
  });
}

for (const [width, height] of [
  [1100, 800],
  [1440, 900],
] as const) {
  test(`the metadata editor stays contained at ${width}px`, async ({ page }) => {
    const errors = trackPageErrors(page);
    await openEditor(page, width, height);

    const inspector = page.locator('.library-inspector');
    const form = inspector.locator('.metadata-form');
    await form.getByLabel('Title', { exact: true }).fill(WIDE_TITLE);
    await form.getByLabel('DOI', { exact: true }).fill(WIDE_DOI);

    const before = await containment(page);
    expect(before.documentOverflow).toBeLessThanOrEqual(1);
    expect(before.inspectorOverflow).toBeLessThanOrEqual(1);
    expect(before.formOverflow).toBeLessThanOrEqual(1);
    expect(before.inspectorHeight).toBeLessThanOrEqual(before.viewportHeight - 60);
    expect(before.inspectorScrollHeight).toBeGreaterThan(before.inspectorClientHeight);

    // The action row is pinned, so the form never buries Save below the fold.
    const save = page.getByRole('button', { name: 'Save metadata' });
    await expect(save).toBeVisible();
    await expect(save).toBeInViewport();
    await save.click();
    await expect(page.getByText('Metadata saved.', { exact: true }).first()).toBeVisible();

    // The form's own save refresh must not blank a DOI that `cslFromSource`
    // cannot carry; the field still shows what the user saved.
    await expect(form.getByLabel('DOI', { exact: true })).toHaveValue(WIDE_DOI);

    // The saved title is now the 300-character one above the form: two lines,
    // ellipsised, with the full text still available to the pointer.
    const title = inspector.locator('.library-inspector__title');
    await expect(title).toHaveAttribute('title', WIDE_TITLE);
    const clamp = await title.evaluate((element) => {
      const style = getComputedStyle(element);
      return {
        clientHeight: element.clientHeight,
        lineHeight: Number.parseFloat(style.lineHeight),
        lineClamp: style.getPropertyValue('-webkit-line-clamp'),
      };
    });
    expect(clamp.lineClamp).toBe('2');
    expect(clamp.clientHeight).toBeLessThanOrEqual(clamp.lineHeight * 2 + 1);

    // The saved row re-renders the inspector; it must not widen then either.
    const after = await containment(page);
    expect(after.documentOverflow).toBeLessThanOrEqual(1);
    expect(after.inspectorOverflow).toBeLessThanOrEqual(1);
    expect(after.formOverflow).toBeLessThanOrEqual(1);

    expect(errors, `pageerror: ${errors.join(' | ')}`).toEqual([]);
  });
}
