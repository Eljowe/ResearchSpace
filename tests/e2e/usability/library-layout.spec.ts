import { expect, test, type Page } from '@playwright/test';

// The first navigation transforms the lazy library route chunk on a cold Vite
// server; allow more than the default 30 s on this machine.
test.describe.configure({ timeout: 90_000 });

/**
 * Library list layout guard (TASKS responsive-layout).
 *
 * The list used to keep a 720px table minimum at every width, so with the
 * sidebar in flow the scrollport was 666px at 960 and 246px at 640: the table
 * scrolled sideways and the row actions sat outside the visible area. These
 * specs drive the real component tree against the mocked IPC at every supported
 * shell width and assert the repaired contract: the page never scrolls
 * sideways, the list never scrolls sideways, the project sidebar is a
 * disclosure below the full shell, the row actions stay on screen, and defs
 * (title, subtitle) are not clipped.
 *
 * The shell boundaries restate `src/lib/layout/breakpoints.ts` on purpose, as
 * Playwright cannot import app modules.
 */

const SHOT_DIR = '.hallmark/library';

const VIEWPORTS: readonly {
  width: number;
  height: number;
  shell: 'tight' | 'narrow' | 'compact' | 'full';
}[] = [
  { width: 640, height: 480, shell: 'tight' },
  { width: 720, height: 720, shell: 'narrow' },
  { width: 800, height: 900, shell: 'narrow' },
  { width: 900, height: 700, shell: 'compact' },
  { width: 960, height: 1040, shell: 'compact' },
  { width: 1024, height: 768, shell: 'compact' },
  { width: 1100, height: 700, shell: 'full' },
  { width: 1280, height: 800, shell: 'full' },
  { width: 1440, height: 900, shell: 'full' },
  { width: 1920, height: 1080, shell: 'full' },
];

async function openLibrary(
  page: Page,
  width: number,
  height: number,
  shell: string,
): Promise<void> {
  await page.setViewportSize({ width, height });
  await page.goto('/#/');
  await expect(page.locator('html')).toHaveAttribute('data-app-ready', 'true');
  await expect(page.locator('html')).toHaveAttribute('data-shell', shell);
  await expect(page.locator('tbody tr.library-row').first()).toBeVisible();
}

/** The list must never carry a horizontal scrollbar, at any supported width. */
async function expectListFits(page: Page, where: string): Promise<void> {
  const scrollport = page.locator('.library-table__scroll');
  const overflow = await scrollport.evaluate(
    (element) => element.scrollWidth - element.clientWidth,
  );
  expect(overflow, `the paper list scrolls sideways at ${where}`).toBeLessThanOrEqual(1);
}

/** The whole document must never scroll sideways. */
async function expectDocumentFits(page: Page, where: string): Promise<void> {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow, `the document scrolls sideways at ${where}`).toBeLessThanOrEqual(1);
}

/**
 * A visible text container whose content is wider than its box must be an
 * explicit truncation: `text-overflow: ellipsis` or a line clamp. Anything else
 * is text the user cannot reach.
 */
async function expectNoHiddenText(page: Page, where: string): Promise<void> {
  const offenders = await page.evaluate(() => {
    const isRendered = (element: HTMLElement): boolean => {
      if (element.getClientRects().length === 0) return false;
      for (let node: HTMLElement | null = element; node !== null; node = node.parentElement) {
        const style = getComputedStyle(node);
        // `.sr-only` is a visually hidden live region: its 1px box is not a
        // text container a user can see, so it cannot be "clipped text".
        if (
          style.display === 'none' ||
          style.visibility === 'hidden' ||
          style.opacity === '0' ||
          style.clipPath !== 'none'
        ) {
          return false;
        }
      }
      return true;
    };

    const describe = (element: HTMLElement): string => {
      const className =
        element.classList.length === 0
          ? ''
          : `.${Array.from(element.classList).slice(0, 3).join('.')}`;
      const text = (element.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 50);
      return `${element.tagName.toLowerCase()}${className} "${text}" sw=${element.scrollWidth} cw=${element.clientWidth}`;
    };

    const controls = new Set(['BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'OPTION']);
    const found: string[] = [];

    for (const element of document.querySelectorAll<HTMLElement>('.page *')) {
      if (controls.has(element.tagName)) continue;
      if (!isRendered(element)) continue;
      if (element.clientWidth <= 0) continue;

      const hasDirectText = Array.from(element.childNodes).some(
        (node) => node.nodeType === Node.TEXT_NODE && (node.textContent ?? '').trim().length > 0,
      );
      if (!hasDirectText) continue;
      if (element.scrollWidth <= element.clientWidth + 1) continue;

      const style = getComputedStyle(element);
      const clamped = style.getPropertyValue('-webkit-line-clamp');
      const explicitTruncation =
        style.textOverflow === 'ellipsis' ||
        (clamped !== '' && clamped !== 'none' && clamped !== '0');
      if (!explicitTruncation) found.push(describe(element));
    }

    return found;
  });

  expect(offenders, `text is clipped without an ellipsis at ${where}`).toEqual([]);
}

for (const { width, height, shell } of VIEWPORTS) {
  test(`library list stays inside the window at ${width}x${height}`, async ({ page }) => {
    const where = `${width}x${height} (${shell})`;
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(`pageerror: ${error.message}`));
    page.on('console', (message) => {
      if (message.type() === 'error') errors.push(`console.error: ${message.text()}`);
    });

    await openLibrary(page, width, height, shell);

    await expectDocumentFits(page, where);
    await expectListFits(page, where);

    // The page title is the one heading that must never be clipped by the head
    // wrapping; the subtitle may clamp to two lines instead.
    const title = page.locator('.page__title');
    const titleBox = await title.evaluate((element) => {
      const rect = element.getBoundingClientRect();
      return {
        left: rect.left,
        right: rect.right,
        scrollWidth: element.scrollWidth,
        clientWidth: element.clientWidth,
      };
    });
    expect(
      titleBox.left,
      `the page title is clipped on the left at ${where}`,
    ).toBeGreaterThanOrEqual(-1);
    expect(
      titleBox.right,
      `the page title is clipped on the right at ${where}`,
    ).toBeLessThanOrEqual(width + 1);
    expect(titleBox.scrollWidth, `the page title text is cut off at ${where}`).toBeLessThanOrEqual(
      titleBox.clientWidth + 1,
    );

    const toggle = page.getByRole('button', { name: 'Projects and filters', exact: true });
    const sidebar = page.locator('#library-filters');
    const main = page.locator('.library-main');
    const layout = page.locator('.library-layout');

    if (width < 1100) {
      // Below full the sidebar is a closed disclosure first: the list owns the
      // width, and the toggle opens the same project list on top of it.
      await expect(toggle, `the sidebar toggle is missing at ${where}`).toBeVisible();
      await expect(toggle).toHaveAttribute('aria-controls', 'library-filters');
      await expect(toggle).toHaveAttribute('aria-expanded', 'false');
      await expect(sidebar, `the sidebar is open without a request at ${where}`).toBeHidden();

      const [mainWidth, layoutWidth] = await Promise.all([
        main.evaluate((element) => element.getBoundingClientRect().width),
        layout.evaluate((element) => element.getBoundingClientRect().width),
      ]);
      expect(
        Math.abs(mainWidth - layoutWidth),
        `the closed list is not full width at ${where}: ${mainWidth} of ${layoutWidth}`,
      ).toBeLessThanOrEqual(1);

      await toggle.click();
      await expect(toggle).toHaveAttribute('aria-expanded', 'true');
      await expect(sidebar, `the sidebar did not open at ${where}`).toBeVisible();

      await toggle.click();
      await expect(toggle).toHaveAttribute('aria-expanded', 'false');
      await expect(sidebar, `the sidebar did not close at ${where}`).toBeHidden();
    } else {
      // From full up the sidebar is exactly the panel it always was.
      await expect(toggle, `the sidebar toggle is still shown at ${where}`).toBeHidden();
      await expect(sidebar, `the sidebar is missing at ${where}`).toBeVisible();
    }

    // The row actions are the content that used to sit outside the list's
    // scrollport on the smallest windows.
    if (width <= 800) {
      const firstRow = page.locator('tbody tr.library-row').first();
      const actions = firstRow.locator('.library-row__actions .btn');
      await expect(actions).toHaveCount(2);
      for (let index = 0; index < 2; index += 1) {
        const box = await actions.nth(index).boundingBox();
        const label = await actions.nth(index).getAttribute('aria-label');
        expect(box, `row action ${index} has no box at ${where}`).not.toBeNull();
        expect(
          box?.x ?? -1,
          `row action "${label}" starts outside the window at ${where}`,
        ).toBeGreaterThanOrEqual(-1);
        expect(
          (box?.x ?? 0) + (box?.width ?? Number.POSITIVE_INFINITY),
          `row action "${label}" ends outside the window at ${where}`,
        ).toBeLessThanOrEqual(width + 1);
        expect(
          (box?.y ?? 0) + (box?.height ?? Number.POSITIVE_INFINITY),
          `row action "${label}" is below the window at ${where}`,
        ).toBeLessThanOrEqual(height + 1);
      }
    }

    await expectNoHiddenText(page, where);
    expect(errors, `page errors at ${where}: ${errors.join(' | ')}`).toEqual([]);
  });
}

test('library screenshots at the reported sizes', async ({ page }) => {
  test.setTimeout(90_000);

  const shots: readonly { width: number; height: number; shell: string; name: string }[] = [
    { width: 640, height: 480, shell: 'tight', name: 'library-640x480.png' },
    { width: 960, height: 1040, shell: 'compact', name: 'library-960x1040.png' },
    { width: 1440, height: 900, shell: 'full', name: 'library-1440x900.png' },
  ];

  for (const shot of shots) {
    await openLibrary(page, shot.width, shot.height, shot.shell);
    await page.evaluate(async () => {
      await document.fonts.ready;
    });
    await page.screenshot({ path: `${SHOT_DIR}/${shot.name}`, animations: 'disabled' });
  }
});
