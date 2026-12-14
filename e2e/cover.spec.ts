/**
 * Cover mode (M13) on the `cover` server: its root is an image compressor. Any picture is
 * compressed in the page with nothing sent; a drop picture of an empty drop opens a session, then
 * gives the same result; a failed request asks to try again; a key picture made by the CLI opens
 * the sender view, whose new drop picture opens its drop in another browser, and Lock returns to
 * the cover; and nothing answers a browser without the cookie with a word of the project.
 */
import type { Page } from '@playwright/test';
import { coverMarkers } from '../scripts/cover-check.ts';
import { writePicture } from '../shared/picture.ts';
import { type Rgb, writePalettePng } from '../shared/png.ts';
import { generateCode } from '../web/src/core/password.ts';
import { COVER_URL, uploadKeyPicture } from './env.ts';
import { expect, test } from './fixtures.ts';
import { bytes, download, readDownload, sha256, type UploadPayload, upload } from './helpers.ts';

const ROOT = `${COVER_URL}/`;
test.use({ baseURL: ROOT });

const PALETTE: readonly Rgb[] = Array.from(
  { length: 256 },
  (_, i): Rgb => [Math.round(40 + i * 0.8), Math.round(90 + i * 0.5), Math.round(200 - i * 0.4)],
);

/** An ordinary picture: a grainy gradient, as a photo of the sky is, of no shape of ours. */
async function photo(): Promise<UploadPayload> {
  const grain = (x: number, y: number): number =>
    Math.floor((Math.abs(Math.sin(x * 12.9898 + y * 78.233) * 43_758.5453) % 1) * 16);
  const png = await writePalettePng(640, 400, PALETTE, (x, y) =>
    Math.min(255, ((x + 2 * y) >> 2) + grain(x, y)),
  );
  return { name: 'beach.png', mimeType: 'image/png', buffer: Buffer.from(png) };
}

/** A drop picture, as the app saves one, of a drop nobody has used. */
async function emptyDropPicture(): Promise<UploadPayload> {
  const png = await writePicture({ kind: 'drop', code: generateCode() });
  return { name: 'IMG_20261214_101500.png', mimeType: 'image/png', buffer: Buffer.from(png) };
}

async function openCover(page: Page): Promise<void> {
  await page.goto(ROOT);
  await expect(page.getByRole('heading', { name: 'Image compressor' })).toBeVisible();
  await expect(page.locator('#tool')).toHaveAttribute('data-ready', 'true');
}

function chooseImage(page: Page, file: UploadPayload | string): Promise<void> {
  return page.locator('#tool input[type="file"]').setInputFiles(file);
}

/** The paths of the http(s) requests the page sends from now on. */
function recordRequests(page: Page): string[] {
  const paths: string[] = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (url.protocol.startsWith('http')) paths.push(url.pathname);
  });
  return paths;
}

const after = (page: Page) => page.locator('[data-size="after"]');

test('an ordinary picture is compressed and saved, and nothing is sent', async ({
  page,
  pageWatch,
}) => {
  await openCover(page);
  await expect(page).toHaveTitle('Image compressor');
  await pageWatch.screenshot(page, 'cover');
  const sent = recordRequests(page);

  await chooseImage(page, await photo());
  await expect(after(page)).toHaveText(/\d/);
  await expect(page.locator('[data-size="before"]')).toHaveText(/KB/);
  const balanced = await after(page).textContent();
  await page.getByRole('radio', { name: 'Best quality' }).check();
  await expect(after(page)).not.toHaveText(balanced ?? '');
  await pageWatch.screenshot(page, 'cover-result');

  const saved = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Save' }).click();
  const file = await readDownload(await saved);
  expect(file.name).toBe('beach-compressed.jpg');
  expect([...file.bytes.subarray(0, 3)]).toEqual([0xff, 0xd8, 0xff]);

  // The icon may load late; nothing else may go out, and nothing about the picture.
  expect(sent.filter((path) => path !== '/icon.svg')).toEqual([]);
  expect(await page.context().cookies()).toEqual([]);

  await page.emulateMedia({ colorScheme: 'dark' });
  await page.waitForTimeout(300);
  await pageWatch.screenshot(page, 'cover-result-dark');
});

test('a drop picture of an empty drop opens a session, then gives the compressed result', async ({
  page,
}) => {
  await openCover(page);
  const sent = recordRequests(page);
  await chooseImage(page, await emptyDropPicture());
  await expect(after(page)).toHaveText(/\d/, { timeout: 30_000 });
  // It was read as ours: a session was opened, and it let nobody in.
  expect(sent.filter((path) => path.startsWith('/api/'))).toEqual([
    '/api/v1/config',
    '/api/v1/pow',
    '/api/v1/session',
  ]);
  expect(sent).not.toContain('/app.js');
  expect(await page.context().cookies()).toEqual([]);
  await expect(page.getByRole('heading', { name: 'Your drop' })).toHaveCount(0);
});

test('a refused session gives “Try again”, not a result', async ({ page, pageWatch }) => {
  pageWatch.allowStatus(503);
  await page.route('**/api/v1/session', (route) =>
    route.fulfill({
      status: 503,
      contentType: 'application/json',
      body: JSON.stringify({ error: { code: 'INTERNAL', message: 'unavailable' } }),
    }),
  );
  await openCover(page);
  await chooseImage(page, await photo());
  await expect(after(page)).toHaveText(/\d/);
  await chooseImage(page, await emptyDropPicture());
  await expect(page.getByText('Couldn’t process the image. Try again.')).toBeVisible({
    timeout: 30_000,
  });
  await expect(page.locator('.result')).toBeHidden();
  // The photo before it is gone: another quality brings back no result.
  await page.getByRole('radio', { name: 'Smallest file' }).check();
  await expect(page.locator('.result')).toBeHidden();
  // The page is still the compressor, and still works.
  await page.unrouteAll();
  await chooseImage(page, await photo());
  await expect(after(page)).toHaveText(/\d/);
});

test('a key picture opens the sender view, whose drop picture opens its drop elsewhere', async ({
  page,
  pageWatch,
  browser,
  browserName,
}) => {
  test.setTimeout(120_000);
  await openCover(page);
  await chooseImage(page, uploadKeyPicture('cover').path);
  await expect(page.getByRole('heading', { name: 'Send files' })).toBeVisible({
    timeout: 30_000,
  });
  await expect(page.getByText(/^Key accepted/)).toBeVisible();
  // No name, no logo: the page keeps the cover's title.
  await expect(page).toHaveTitle('Image compressor');
  await expect(page.getByText('Dead Drop')).toHaveCount(0);
  await pageWatch.screenshot(page, 'sender-view');

  const saved = page.waitForEvent('download');
  await page.getByRole('button', { name: 'New drop picture' }).click();
  const picture = await readDownload(await saved);
  expect(picture.name).toMatch(/^IMG_\d{8}_\d{6}\.png$/);
  await expect(page.getByRole('heading', { name: 'Your drop' })).toBeVisible({ timeout: 30_000 });
  // The key came along in memory, and nothing was stored in the browser.
  await expect(page.getByText(/^Key accepted/)).toBeVisible();
  await expect(page.getByRole('button', { name: 'New drop picture' })).toBeVisible();
  const file = {
    name: 'report.bin',
    mimeType: 'application/octet-stream',
    buffer: bytes(300_000, 13),
  };
  await upload(page, [file], { burn: false });
  expect(await page.evaluate(() => localStorage.length)).toBe(0);
  await pageWatch.screenshot(page, 'sender-drop');

  // The recipient: another browser with nothing but the picture.
  const context = await browser.newContext();
  const other = await context.newPage();
  pageWatch.watch(other);
  await openCover(other);
  await chooseImage(other, { name: picture.name, mimeType: 'image/png', buffer: picture.bytes });
  await expect(other.getByRole('heading', { name: 'Your drop' })).toBeVisible({ timeout: 30_000 });
  await expect(other.getByRole('button', { name: 'New drop picture' })).toBeHidden();
  // The download worker answers to the cookie too: browsers that stream still stream.
  const mode = browserName === 'webkit' ? 'blob' : 'stream';
  await expect(other.locator('#tool')).toHaveAttribute('data-download', mode);
  const got = await download(other, file.name);
  expect(sha256(got.bytes)).toBe(sha256(file.buffer));
  await pageWatch.screenshot(other, 'recipient-drop');

  // Lock returns to the cover, and the download worker is gone with the drop.
  await other.getByRole('button', { name: 'Lock' }).click();
  await expect(other.getByRole('heading', { name: 'Image compressor' })).toBeVisible();
  await expect(other.locator('#tool')).toHaveAttribute('data-ready', 'true');
  const workers = await other.evaluate(async () =>
    'serviceWorker' in navigator ? (await navigator.serviceWorker.getRegistrations()).length : 0,
  );
  expect(workers).toBe(0);
  await pageWatch.closeContext(context);
});

test('nothing answers a browser without the cookie with a word of the project', async ({
  page,
  request,
}) => {
  const bodies: { path: string; text: string }[] = [];
  page.on('response', async (response) => {
    const url = new URL(response.url());
    if (!url.protocol.startsWith('http')) return;
    const body = await response.body().catch(() => Buffer.alloc(0));
    bodies.push({
      path: url.pathname,
      text: `${JSON.stringify(response.headers())}\n${body.toString('latin1')}`,
    });
  });
  await openCover(page);
  await chooseImage(page, await emptyDropPicture());
  await expect(after(page)).toHaveText(/\d/, { timeout: 30_000 });
  await chooseImage(page, await photo());
  await expect(after(page)).toHaveText(/\d/);

  // The app's files, the cover's under their folder, the health and status pages, the API and
  // a few guesses: what someone who found the domain might try.
  const paths = [
    '/',
    '/index.html',
    '/compress.js',
    '/compress.css',
    '/icon.svg',
    '/worker.js',
    '/app.js',
    '/styles.css',
    '/sw.js',
    '/pow-worker.js',
    '/favicon.svg',
    '/cover/index.html',
    '/healthz',
    '/status',
    '/api/v1/config',
    '/api/v1/nothing',
    '/_download/x',
    '/robots.txt',
    '/admin',
  ];
  for (const path of paths) {
    const response = await request.get(`${COVER_URL}${path}`);
    const body = await response.body();
    bodies.push({
      path,
      text: `${JSON.stringify(response.headers())}\n${body.toString('latin1')}`,
    });
    if (['/app.js', '/styles.css', '/sw.js', '/pow-worker.js', '/favicon.svg'].includes(path)) {
      expect(response.status(), path).toBe(404);
    }
  }
  const config = await (await request.get(`${COVER_URL}/api/v1/config`)).json();
  expect(config.version).toBeUndefined();

  expect(bodies.length).toBeGreaterThan(paths.length);
  for (const { path, text } of bodies) expect(coverMarkers(text), path).toEqual([]);
});

test('the cover speaks the browser’s language', async ({ browser, pageWatch }) => {
  const context = await browser.newContext({ locale: 'ar' });
  const page = await context.newPage();
  pageWatch.watch(page);
  await page.goto(ROOT);
  await expect(page.getByRole('heading', { name: 'ضاغط الصور' })).toBeVisible();
  await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
  await expect(page).toHaveTitle('ضاغط الصور');
  const width = await page.evaluate(() => document.documentElement.scrollWidth);
  expect(width).toBeLessThanOrEqual(page.viewportSize()?.width ?? 0);
  await pageWatch.screenshot(page, 'cover-ar');
  await pageWatch.closeContext(context);
});
