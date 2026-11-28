import { expect, test, type Page } from '@playwright/test';

/**
 * Startup splash handover (bug: "sometimes the window opens empty").
 *
 * The main window starts hidden behind the inline `#boot-splash`. It is dropped
 * only when the shell reports its first route painted (`data-app-ready`), so the
 * splash window at `#/splash` must keep it because that window never sets the
 * flag. Both halves run in browser mode, where the handover is all CSS.
 *
 * The splash also has to paint in the stored theme before any module runs; two
 * tests below cover the static paint with the shell out of the way.
 */

const APP_NAME = 'researchSpace';
const THEME_KEY = 'researchSpace.theme';

function trackPageErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  return errors;
}

/**
 * Channel numbers of a computed colour, on the 0-255 sRGB scale. Chromium
 * preserves the authored `oklch()` form here (and reports legacy colours as
 * `rgb()`/`rgba()`), so both are parsed; anything else fails loudly rather than
 * silently comparing the wrong scale.
 */
function rgbChannels(value: string): number[] {
  const match = /^rgba?\(([^)]+)\)$/.exec(value.trim());
  if (match === null) {
    throw new Error(`expected a computed rgb()/rgba() colour, got "${value}"`);
  }
  const channels = (match[1] ?? '')
    .split(/[\s,/]+/)
    .filter((part) => part.length > 0)
    .slice(0, 3)
    .map((part) => Number(part));
  if (channels.length !== 3 || channels.some((channel) => !Number.isFinite(channel))) {
    throw new Error(`could not parse a computed colour from "${value}"`);
  }
  return channels;
}

/** A single oklch() component; percentages follow the CSS Color 4 ranges. */
function oklchComponent(raw: string | undefined, percentScale: number): number {
  if (raw === undefined) throw new Error('oklch() is missing a component');
  const percent = raw.endsWith('%');
  const value = Number(percent ? raw.slice(0, -1) : raw);
  if (!Number.isFinite(value)) throw new Error(`could not parse oklch() component "${raw}"`);
  return percent ? (value / 100) * percentScale : value;
}

/** Gamma-encodes one linear sRGB channel to its 0-255 byte. */
function encodeChannel(linear: number): number {
  const clamped = Math.min(1, Math.max(0, linear));
  const encoded =
    clamped <= 0.0031308 ? 12.92 * clamped : 1.055 * Math.pow(clamped, 1 / 2.4) - 0.055;
  return Math.round(encoded * 255);
}

/** OKLCH -> sRGB channels, so the same thresholds work whatever Chromium prints. */
function oklchChannels(value: string): number[] {
  const match = /^oklch\(([^)]+)\)$/.exec(value.trim());
  if (match === null) {
    throw new Error(`expected a computed oklch() colour, got "${value}"`);
  }
  const [lRaw, cRaw, hRaw] = (match[1] ?? '').split(/[\s,/]+/).filter((part) => part.length > 0);
  const lightness = oklchComponent(lRaw, 1);
  const chroma = oklchComponent(cRaw, 0.4);
  const hue = (oklchComponent(hRaw, 360) * Math.PI) / 180;

  // OKLCH -> OKLab -> LMS -> linear sRGB (the published matrices).
  const a = chroma * Math.cos(hue);
  const b = chroma * Math.sin(hue);
  const l = (lightness + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (lightness - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (lightness - 0.0894841775 * a - 1.291485548 * b) ** 3;

  return [
    encodeChannel(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s),
    encodeChannel(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s),
    encodeChannel(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s),
  ];
}

function colorChannels(value: string): number[] {
  const trimmed = value.trim();
  if (/^rgba?\(/i.test(trimmed)) return rgbChannels(trimmed);
  if (/^oklch\(/i.test(trimmed)) return oklchChannels(trimmed);
  throw new Error(`expected a computed rgb()/rgba()/oklch() colour, got "${value}"`);
}

async function computedChannels(
  page: Page,
  selector: string,
  property: 'color' | 'backgroundColor',
) {
  const value = await page
    .locator(selector)
    .evaluate((element, name) => getComputedStyle(element)[name], property);
  return colorChannels(value);
}

test('the main window keeps the splash until the route has painted', async ({ page }) => {
  const errors = trackPageErrors(page);

  await page.goto('/#/library');

  await expect(page.locator('#boot-splash')).toBeHidden();
  await expect(page.locator('html')).toHaveAttribute('data-app-ready', 'true');

  // The lazy route chunk is the point: `.content` holds the library page, not
  // the router's loading placeholder.
  const content = page.locator('.content');
  await expect(content).toBeVisible();
  await expect(content).not.toBeEmpty();
  await expect(content.locator('.page .page__title')).toHaveText('Library');

  expect(errors, `pageerror: ${errors.join(' | ')}`).toEqual([]);
});

test('the splash window keeps the splash up and never reports readiness', async ({ page }) => {
  await page.addInitScript((key) => window.localStorage.setItem(key, 'dark'), THEME_KEY);

  await page.goto('/#/splash');

  const splash = page.locator('#boot-splash');
  await expect(splash).toBeVisible();
  await expect(splash.locator('.boot-splash__name')).toHaveText(APP_NAME);

  // SplashPage has mounted and paced its status to "Ready"; the window still
  // shows the splash because only the main shell announces readiness.
  await expect(page.locator('#boot-splash-status')).toHaveText('Ready', { timeout: 10_000 });
  await expect(splash).toBeVisible();
  await expect(page.locator('html')).not.toHaveAttribute('data-app-ready', 'true');

  // The shell's own effect reads the same key and sets the same attribute, so
  // the mounted app keeps the pre-paint value instead of flipping it.
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
});

test('the static splash paints in the stored dark theme before any module runs', async ({
  page,
}) => {
  const errors = trackPageErrors(page);

  // Stub the app entry so React never mounts: only index.html's inline script
  // and style have run, which is exactly the paint a cold launch shows.
  await page.route('**/src/main.tsx', (route) =>
    route.fulfill({ body: '', contentType: 'application/javascript' }),
  );
  await page.addInitScript((key) => window.localStorage.setItem(key, 'dark'), THEME_KEY);

  await page.goto('/#/splash');

  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  const splash = page.locator('#boot-splash');
  await expect(splash).toBeVisible();

  const background = await computedChannels(page, '#boot-splash', 'backgroundColor');
  expect(background.every((channel) => channel < 90)).toBe(true);

  const nameColor = await computedChannels(page, '.boot-splash__name', 'color');
  expect(nameColor.every((channel) => channel > 200)).toBe(true);

  // The status still holds the static text, proving the shell never ran.
  await expect(page.locator('#boot-splash-status')).toHaveText('Starting…');
  expect(errors, `pageerror: ${errors.join(' | ')}`).toEqual([]);
});

test('a first launch still paints the light splash', async ({ page }) => {
  await page.goto('/#/splash');

  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await expect(page.locator('#boot-splash')).toBeVisible();

  const background = await computedChannels(page, '#boot-splash', 'backgroundColor');
  expect(background.every((channel) => channel > 200)).toBe(true);
});
