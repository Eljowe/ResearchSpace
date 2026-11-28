import { defineConfig, devices } from '@playwright/test';

/** The dev server port: 5173 is held by another local project. */
export const PORT = 5273;

/**
 * Browser-mode e2e (TASKS M2-12): the Vite dev server with the mocked Tauri IPC.
 * One Chromium project; the web server is always started fresh so a stale server
 * never answers for this run.
 *
 * Every spec shares that one dev server, so they run one file at a time in a
 * deterministic order: concurrent workers race the cold, lazily-chunked reader
 * (pdf.js) and produce load-dependent flakes. The 60 s global timeout covers the
 * heavy reader/import specs; the per-test `test.setTimeout` calls stay as they are.
 */
export default defineConfig({
  testDir: 'tests/e2e',
  // Warm the dev server's lazy route chunks before the first spec: a cold
  // transform costs more than the specs' first-paint allowance (see the file).
  globalSetup: './tests/e2e/global-setup.ts',
  fullyParallel: false,
  workers: 1,
  timeout: 60_000,
  retries: 0,
  // A cold Vite dev server transforms lazy route chunks on first navigation, so
  // the router's Suspense fallback can still be on screen when Playwright's 5 s
  // assertion default expires. 10 s covers that first paint once at suite level;
  // per-spec first-paint allowances remain as a second layer.
  expect: { timeout: 10_000 },
  reporter: 'list',
  use: {
    baseURL: `http://localhost:${PORT}`,
    trace: 'retain-on-failure',
  },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: {
    // npm 11 swallows the port flag after `npm run dev --` (and keeps a literal
    // `--` when Playwright runs the command through cmd), while Vite binds
    // IPv6-only by default. Invoking the dev server directly with an IPv4 host
    // is the one form that reliably answers on this machine.
    command: `npx vite --port ${PORT} --host 127.0.0.1`,
    url: `http://localhost:${PORT}`,
    reuseExistingServer: false,
    timeout: 120_000,
  },
});
