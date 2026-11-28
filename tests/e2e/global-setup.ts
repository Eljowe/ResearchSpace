import { chromium } from '@playwright/test';
import { PORT } from '../../playwright.config';

/**
 * Warm the fresh Vite dev server before the suite starts.
 *
 * Playwright starts `webServer` before `globalSetup`, and the first request for
 * a lazy route module on a cold server here takes over 30 s to transform
 * (pdf.js alone is seconds of that). The specs give a cold first paint a 20 s
 * allowance, which is not enough for that one-time cost, so the first spec in
 * the run would fail only on a cold machine. Visiting every route once here
 * pays the transform cost before the clock starts, and every spec then sees a
 * warm module graph.
 *
 * The routes mirror the rail: Library, Reader, Board, Notes, Search, Settings.
 */
const ROUTES = ['#/', '#/reader', '#/board', '#/notes', '#/search', '#/settings'] as const;

export default async function warmDevServer(): Promise<void> {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    // The cold transform is exactly what this setup waits for, so the default
    // 30 s navigation timeout would fail the warm-up itself.
    page.setDefaultTimeout(120_000);
    page.setDefaultNavigationTimeout(120_000);

    for (const route of ROUTES) {
      await page.goto(`http://localhost:${PORT}/${route}`);
      // The shell commits immediately; its `.content` holds the router's
      // Suspense placeholder until the route chunk has finished transforming.
      await page.locator('.content').waitFor({ state: 'attached' });
      await page
        .locator('.content [role="status"][aria-busy="true"]')
        .waitFor({ state: 'detached' });
    }
  } finally {
    await browser.close();
  }
}
