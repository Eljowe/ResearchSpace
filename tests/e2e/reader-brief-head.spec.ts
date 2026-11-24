import { expect, test, type Page } from '@playwright/test';

// The first navigation transforms the lazy reader chunk (including pdf.js) on a
// cold Vite server, and under a full-suite run that cold-chunk import can take a
// minute on its own; allow more than the default 30 s on this machine.
test.describe.configure({ timeout: 150_000 });

/**
 * The brief summary/claims split (TASKS M6-14).
 *
 * The separator under the summary carries the summary's own height, the pane
 * ABOVE it. The handle used to move the boundary against the pointer because a
 * horizontal handle always meant "the pane below"; these assertions pin the
 * corrected sense: dragging down grows the summary, ArrowDown steps it taller,
 * and the choice survives a reload. The offline stub brief keeps its summary
 * handle on screen at every width, so it is the fixture for the first test; the
 * second imports a synthetic PDF, generates a mock brief and proves the same
 * sense on the real `BriefPane`.
 */

const READER_URL = '/#/reader/src-001';

/** The key this split owns; the other reader keys are cleared with it. */
const HEAD_SPLIT_KEY = 'researchSpace.reader.briefHeadSplit.v1';
const PANE_STORAGE_KEY = 'researchSpace.reader.panes.v1';
const NOTES_OPEN_KEY = 'researchSpace.reader.notesOpen';
const BRIEF_SPLIT_KEY = 'researchSpace.reader.briefSplit.v1';
const RAIL_SPLIT_KEY = 'researchSpace.reader.railSplit.v2';

/** Collect uncaught page errors and console errors; the test asserts they stayed empty. */
function trackErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(`pageerror: ${error.message}`));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(`console.error: ${message.text()}`);
  });
  return errors;
}

/** Two animation frames: long enough for the ResizeObserver pane fit to settle. */
async function settleLayout(page: Page): Promise<void> {
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      }),
  );
}

/** Navigate at a size and wait for the shell, then the stub article. */
async function openReader(page: Page, width: number, height: number): Promise<void> {
  await page.setViewportSize({ width, height });
  await page.goto(READER_URL);
  await expect(page.locator('html')).toHaveAttribute('data-app-ready', 'true');
  await expect(page.locator('.reader-doc .doc__title')).toBeVisible();
  await settleLayout(page);
}

async function clearReaderStorage(page: Page): Promise<void> {
  await page.evaluate(
    ([headSplit, panes, notesOpen, briefSplit, railSplit]) => {
      window.localStorage.removeItem(headSplit);
      window.localStorage.removeItem(panes);
      window.localStorage.removeItem(notesOpen);
      window.localStorage.removeItem(briefSplit);
      window.localStorage.removeItem(railSplit);
    },
    [HEAD_SPLIT_KEY, PANE_STORAGE_KEY, NOTES_OPEN_KEY, BRIEF_SPLIT_KEY, RAIL_SPLIT_KEY] as const,
  );
}

/** The summary block's rendered height, the value the separator carries. */
async function readHeadHeight(page: Page): Promise<number> {
  return page.locator('#reader-brief > .brief__head').evaluate((element) => {
    const height = element.getBoundingClientRect().height;
    if (height <= 0) throw new Error('the brief summary has no height');
    return height;
  });
}

/**
 * The real pane nests its head one level deeper than the stub: both live inside
 * `#reader-brief`, but only the stub's head is a direct child.
 */
const REAL_PANE_HEAD = '#reader-brief .brief-pane > .brief__head';

/** The real pane's summary height, read from the element `BriefPane` renders. */
async function readRealHeadHeight(page: Page): Promise<number> {
  return page.locator(REAL_PANE_HEAD).evaluate((element) => {
    const height = element.getBoundingClientRect().height;
    if (height <= 0) throw new Error('the real brief summary has no height');
    return height;
  });
}

/**
 * A one-page text PDF, built here so the spec runs without the downloaded
 * fixtures. Copied from `import-dialog.spec.ts`, whose queue needs the same
 * bytes: pdf.js reads it as one text item of ~180 characters, which clears the
 * low-text density check and leaves one section for the brief.
 */
function syntheticPdf(label: string): Uint8Array {
  const text = `Synthetic import fixture for ${label}. This page carries a usable text layer long enough to clear the low text density check that the import queue runs.`;
  const content = `BT /F1 12 Tf 72 720 Td (${text.replace(/[()\\]/g, '')}) Tj ET`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>',
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let body = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((object, index) => {
    offsets.push(body.length);
    body += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xrefStart = body.length;
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) body += `${String(offset).padStart(10, '0')} 00000 n \n`;
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;
  return new TextEncoder().encode(body);
}

/**
 * Playwright file payloads carry a Node `Buffer`; this tsconfig omits Node
 * types, so the runtime constructor is read through a structural type.
 */
const NodeBuffer = (globalThis as unknown as { Buffer: { from(data: Uint8Array): Uint8Array } })
  .Buffer;

function pdfPayload(name: string) {
  return { name, mimeType: 'application/pdf', buffer: NodeBuffer.from(syntheticPdf(name)) };
}

const IMPORT_FILE = 'real-brief.pdf';

/**
 * Imports the synthetic PDF through the library dialog and opens the imported
 * paper. The bytes stay in the in-memory ByteStore, so the reader loads this
 * file in the same page session; a reload would lose it. Returns nothing: the
 * caller waits for the real pane.
 */
async function importAndOpen(page: Page): Promise<void> {
  await page.goto('/#/library');
  const trigger = page
    .locator('.page__actions')
    .getByRole('button', { name: 'Import', exact: true });
  await trigger.click();

  const dialog = page.getByRole('dialog', { name: 'Import papers' });
  await expect(dialog).toBeVisible();
  await dialog.locator('input[type="file"]').setInputFiles(pdfPayload(IMPORT_FILE));

  const row = dialog
    .getByRole('region', { name: 'Import queue' })
    .getByRole('listitem')
    .filter({ hasText: IMPORT_FILE });
  await expect(row.getByText('Imported', { exact: true })).toBeVisible({ timeout: 60_000 });
  // The queue's Open closes the dialog and routes to the new source, whose
  // browser id is `browser-import-<n>`.
  await row.getByRole('button', { name: 'Open', exact: true }).click();
  await expect(page).toHaveURL(/#\/reader\/browser-import-/);
}

/** Drag the summary separator by `deltaY` px with the pointer. */
async function dragSummary(page: Page, deltaY: number): Promise<void> {
  const handle = page.getByRole('separator', { name: 'Resize brief summary' });
  const box = await handle.boundingBox();
  expect(box, 'the brief summary handle has no box').not.toBeNull();
  if (box === null) return;

  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x, y + deltaY, { steps: 5 });
  await page.mouse.up();
  await settleLayout(page);
}

test('the brief summary split follows the pointer, steps and persists', async ({ page }) => {
  const errors = trackErrors(page);

  // A tall window leaves 24 px of movement inside the summary's range.
  await openReader(page, 1440, 1000);

  // Start from no stored choice: the summary keeps its natural height until the
  // first drag. A reload after clearing is what a fresh reader sees.
  await clearReaderStorage(page);
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-app-ready', 'true');
  await expect(page.locator('.reader-doc .doc__title')).toBeVisible();
  await settleLayout(page);

  const handle = page.getByRole('separator', { name: 'Resize brief summary' });
  await expect(handle).toBeVisible();
  await expect(handle).toHaveAttribute('aria-orientation', 'horizontal');
  await expect(handle).toHaveAttribute('aria-valuenow', /\d+/);

  const before = await readHeadHeight(page);
  expect(
    await page.evaluate((key) => window.localStorage.getItem(key), HEAD_SPLIT_KEY),
    'the summary stored a height before the first drag',
  ).toBeNull();

  // Down grows the summary: its value is the head's height, so the boundary
  // follows the pointer instead of running away from it.
  await dragSummary(page, 24);
  const draggedDown = await readHeadHeight(page);
  expect(
    Math.abs(draggedDown - before - 24),
    `dragging down moved the summary ${draggedDown - before} px`,
  ).toBeLessThanOrEqual(2);

  // Up reverses it.
  await dragSummary(page, -24);
  const draggedUp = await readHeadHeight(page);
  expect(
    Math.abs(draggedUp - before),
    `dragging up did not restore the summary (${before} -> ${draggedUp})`,
  ).toBeLessThanOrEqual(2);

  // ArrowDown moves the boundary down, so the summary grows by 16 px and
  // ArrowUp shrinks it back: the same boundary sense as the drag.
  await handle.focus();
  const beforeKey = await readHeadHeight(page);

  await page.keyboard.press('ArrowDown');
  await settleLayout(page);
  const down = await readHeadHeight(page);
  expect(
    Math.abs(down - beforeKey - 16),
    `ArrowDown changed the summary by ${down - beforeKey} px`,
  ).toBeLessThanOrEqual(1);

  await page.keyboard.press('ArrowUp');
  await settleLayout(page);
  const up = await readHeadHeight(page);
  expect(Math.abs(up - beforeKey), 'ArrowUp did not undo the 16 px step').toBeLessThanOrEqual(1);

  // The commit (keyboard or release) is what storage holds: one integer height.
  const stored = await page.evaluate((key) => window.localStorage.getItem(key), HEAD_SPLIT_KEY);
  const parsed: unknown = JSON.parse(stored ?? 'null');
  expect(parsed).toEqual({ head: expect.any(Number) });
  expect(Object.keys(parsed as Record<string, unknown>)).toEqual(['head']);
  const storedHead = (parsed as { head: number }).head;
  expect(storedHead, 'the stored summary height is not the committed one').toBe(Math.round(up));

  // A reload keeps the chosen height instead of falling back to natural.
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-app-ready', 'true');
  await expect(page.locator('.reader-doc .doc__title')).toBeVisible();
  await expect(page.getByRole('separator', { name: 'Resize brief summary' })).toBeVisible();
  await settleLayout(page);

  const reloaded = await readHeadHeight(page);
  expect(
    Math.abs(reloaded - up),
    `the summary height changed across the reload (${up} -> ${reloaded})`,
  ).toBeLessThanOrEqual(2);
  expect(reloaded, 'the summary did not take the stored height').toBeCloseTo(storedHead, 0);

  await clearReaderStorage(page);
  expect(errors, `page errors: ${errors.join(' | ')}`).toEqual([]);
});

test('the real brief summary split follows the pointer and stores its height', async ({ page }) => {
  const errors = trackErrors(page);

  // Wide enough for the three-pane reader and tall enough that +24 px stays
  // inside the summary's range (the stub test needs 1440x1000 for the same
  // reason; the real head is shorter).
  await page.setViewportSize({ width: 1440, height: 900 });
  await importAndOpen(page);

  // The synthetic import plus the reader's cold chunk are what make this wait
  // long: on a full-suite run the transform has not settled after 60 s.
  const pane = page.locator('#reader-brief .brief-pane');
  await expect(pane).toBeVisible({ timeout: 90_000 });

  // Extraction runs after the route opens; the empty state's action stays
  // disabled until the synthetic page yields its one section.
  const generate = page.locator('#reader-brief').getByRole('button', { name: 'Generate brief' });
  await expect(generate).toBeEnabled({ timeout: 60_000 });
  await generate.click();

  // The default provider is the offline mock, so the acknowledgement gates do
  // not open here; a hosted default would need this click before any request.
  const ack = page.getByRole('button', { name: 'Send text and generate' });
  if (await ack.isVisible()) await ack.click();

  const usage = page.locator('#reader-brief .brief-usage');
  const handle = page.getByRole('separator', { name: 'Resize brief summary' });
  await expect(usage).toBeVisible({ timeout: 30_000 });
  await expect(handle).toBeVisible({ timeout: 30_000 });
  await expect(handle).toHaveAttribute('aria-orientation', 'horizontal');
  await page.evaluate(async () => {
    await document.fonts.ready;
  });
  await settleLayout(page);

  const head = page.locator(REAL_PANE_HEAD);
  const before = await readRealHeadHeight(page);

  // The compact head replaced the boxed provider panel: no provider control
  // inside it, and one usage line. The ceiling is this fixture's natural head
  // plus 40 px of slack; it guards against the old panel or a second row
  // creeping back into the summary.
  const HEAD_HEIGHT_CEILING = 423;
  await expect(head.locator('[aria-label="Brief provider"]')).toHaveCount(0);
  await expect(usage).toHaveCount(1);
  expect(
    before,
    `the real summary head measured ${before} px; the compact head must stay under its ceiling`,
  ).toBeLessThanOrEqual(HEAD_HEIGHT_CEILING);

  await page
    .locator('#reader-brief')
    .screenshot({
      path: '.hallmark/reader/brief-head-split-real-1440x900.png',
      animations: 'disabled',
    });

  // Down grows the summary: the separator's value is the head's height, the
  // pane above it. This is the regression the real pane must share with the stub.
  await dragSummary(page, 24);
  const draggedDown = await readRealHeadHeight(page);
  expect(
    Math.abs(draggedDown - before - 24),
    `dragging down moved the real summary ${draggedDown - before} px`,
  ).toBeLessThanOrEqual(2);

  await page.locator('#reader-brief').screenshot({
    path: '.hallmark/reader/brief-head-split-real-dragged-1440x900.png',
    animations: 'disabled',
  });

  // Up restores it.
  await dragSummary(page, -24);
  const draggedUp = await readRealHeadHeight(page);
  expect(
    Math.abs(draggedUp - before),
    `dragging up did not restore the real summary (${before} -> ${draggedUp})`,
  ).toBeLessThanOrEqual(2);

  // The release writes the committed height under the same key the stub uses.
  // No reload assertion: the in-memory import bytes are gone after a reload.
  const stored = await page.evaluate((key) => window.localStorage.getItem(key), HEAD_SPLIT_KEY);
  const parsed: unknown = JSON.parse(stored ?? 'null');
  expect(parsed).toEqual({ head: expect.any(Number) });
  expect(Object.keys(parsed as Record<string, unknown>)).toEqual(['head']);
  expect((parsed as { head: number }).head).toBe(Math.round(draggedUp));

  await clearReaderStorage(page);
  expect(errors, `page errors: ${errors.join(' | ')}`).toEqual([]);
});
