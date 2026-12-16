/**
 * Cover mode (M13) on the `cover` server: its root is an image compressor. Any picture is
 * compressed in the page with nothing sent; a drop picture of an empty drop opens a session, then
 * gives the same result; a failed request asks to try again; a key picture made by the CLI opens
 * the sender view, whose new drop picture opens its drop in another browser, and Lock returns to
 * the cover; and nothing answers a browser without the cookie with a word of the project.
 *
 * Cover traffic (M14): a whole exchange asks only for the cover's names, and every chunk travels
 * as a PNG both ways. The tab keeps the cover's icon throughout: it never shows the drop's state
 * (M19).
 */
import type { BrowserContext, Page, Request } from '@playwright/test';
import { COVER_FILES } from '../scripts/check-page.ts';
import { coverMarkers } from '../scripts/cover-check.ts';
import {
  CHUNK_SIZE,
  COVER_API,
  COVER_APP_SCRIPT,
  COVER_APP_STYLES,
  COVER_DOWNLOAD_SCOPE,
  COVER_DOWNLOAD_WORKER,
  COVER_ROUTES,
  COVER_SETTINGS_META,
  TAG_BYTES,
} from '../shared/contract.ts';
import { base64urlDecode } from '../shared/encoding.ts';
import { writePicture } from '../shared/picture.ts';
import { type Rgb, writePalettePng } from '../shared/png.ts';
import { pngChunkLength } from '../shared/png-chunk.ts';
import { generateCode } from '../web/src/core/password.ts';
import { COVER_URL, uploadKeyPicture } from './env.ts';
import { expect, test } from './fixtures.ts';
import {
  bytes,
  download,
  fileRow,
  isolated,
  readDownload,
  sha256,
  type UploadPayload,
  upload,
} from './helpers.ts';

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

/**
 * The cover's files and the app's, by their cover names: all a browser asks for but the API. The
 * page check's (M15), so the cover list names every file an exchange loads.
 */
const PAGE_FILES = COVER_FILES.map(({ name }) => (name === 'index.html' ? '/' : `/${name}`));
const ID = '[A-Za-z0-9_-]+';
/** The cover table's routes, as patterns, by name. */
const API_PATTERNS = Object.entries(COVER_ROUTES).map(([name, route]) => {
  const path = typeof route === 'function' ? route('<id>', '<index>') : route;
  const source = path.replaceAll('.', '\\.').replace('<id>', ID).replace('<index>', '\\d+');
  return { name, pattern: new RegExp(`^${source}$`) };
});

/** What a path is: a route of the cover table by name, 'page' (a file), 'download', or null. */
function coverName(path: string): string | null {
  if (PAGE_FILES.includes(path)) return 'page';
  if (new RegExp(`^/${COVER_DOWNLOAD_SCOPE}${ID}$`).test(path)) return 'download';
  return API_PATTERNS.find(({ pattern }) => pattern.test(path))?.name ?? null;
}

/** Every http(s) request a context's pages and workers send from now on. */
function recordTraffic(context: BrowserContext): Request[] {
  const requests: Request[] = [];
  context.on('request', (request) => {
    if (request.url().startsWith('http')) requests.push(request);
  });
  return requests;
}

/**
 * Runs in the page before its own scripts: keeps each address the tab's icon has had, so a test
 * can tell whether it ever changed.
 */
function recordIcons(): void {
  const seen: string[] = [];
  Object.assign(window, { e2eIcons: () => seen });
  const note = (): void => {
    const links = document.querySelectorAll<HTMLLinkElement>('link[rel~="icon"]');
    const now = [...links].map((link) => link.href).join();
    if (now !== '' && seen.at(-1) !== now) seen.push(now);
  };
  new MutationObserver(note).observe(document, {
    subtree: true,
    childList: true,
    attributes: true,
  });
}

const iconsOf = (page: Page): Promise<string[]> =>
  page.evaluate(() => (window as unknown as { e2eIcons: () => string[] }).e2eIcons());

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const isPng = (body: Uint8Array | null | undefined) =>
  !!body && PNG_SIGNATURE.every((byte, i) => body[i] === byte);

const SETTINGS = new RegExp(`(<meta name="${COVER_SETTINGS_META}" content=")([\\w-]*)(")`);

/** The config the cover's page carries. */
function settingsOf(html: string): Record<string, unknown> {
  const content = SETTINGS.exec(html)?.[2] ?? '';
  return JSON.parse(new TextDecoder().decode(base64urlDecode(content)));
}

/**
 * A reply as the marker scan reads it, with what is random by nature masked (an ETag, a token, a
 * salt, the settings' encoding): a marker found in those would be chance, not a name.
 */
function readable(headers: Record<string, string>, body: Buffer): string {
  const { etag: _, ...named } = headers;
  const mask = (json: string) => json.replace(/"[\w.~-]{20,}"/g, '"…"');
  let text = body.toString('latin1');
  const type = headers['content-type'] ?? '';
  if (type.startsWith('application/json')) text = mask(text);
  if (type.startsWith('text/html')) {
    text = text.replace(SETTINGS, (_, open, _content, close) => {
      return `${open}${mask(JSON.stringify(settingsOf(text)))}${close}`;
    });
  }
  return `${JSON.stringify(named)}\n${text}`;
}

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
  // It was read as ours: a session was opened (the page carried the config), and it let nobody in.
  expect(sent.filter((path) => coverName(path) !== 'page')).toEqual([
    COVER_ROUTES.pow,
    COVER_ROUTES.session,
  ]);
  expect(sent).not.toContain(`/${COVER_APP_SCRIPT}`);
  expect(await page.context().cookies()).toEqual([]);
  await expect(page.getByRole('heading', { name: 'Your drop' })).toHaveCount(0);
});

test('a refused session gives “Try again”, not a result', async ({ page, pageWatch }) => {
  pageWatch.allowStatus(503);
  await page.route(`**${COVER_ROUTES.session}`, (route) =>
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

  // A picture dragged over the view lights up "Use a drop picture", as it does the other picture
  // fields, and the light goes out when the drag leaves.
  const drag = (type: string) =>
    page.locator('[data-view="sender"]').evaluate((el, type) => {
      const transfer = new DataTransfer();
      transfer.items.add(new File(['x'], 'IMG_1.png', { type: 'image/png' }));
      el.dispatchEvent(
        new DragEvent(type, { dataTransfer: transfer, bubbles: true, cancelable: true }),
      );
    }, type);
  const ring = () =>
    page
      .getByRole('button', { name: 'Use a drop picture' })
      .evaluate((el) => getComputedStyle(el).boxShadow);
  const resting = await ring();
  await drag('dragenter');
  await expect.poll(ring).not.toBe(resting);
  await pageWatch.screenshot(page, 'sender-view-dragging');
  await drag('dragleave');
  await expect.poll(ring).toBe(resting);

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

test('an exchange asks only for the cover’s names, and every chunk is a PNG both ways', async ({
  page,
  pageWatch,
  browser,
  browserName,
}) => {
  test.setTimeout(180_000);
  const sent = recordTraffic(page.context());
  await page.addInitScript(recordIcons);
  await openCover(page);
  await chooseImage(page, uploadKeyPicture('cover').path);
  await expect(page.getByRole('heading', { name: 'Send files' })).toBeVisible({
    timeout: 30_000,
  });
  const saved = page.waitForEvent('download');
  await page.getByRole('button', { name: 'New drop picture' }).click();
  const picture = await readDownload(await saved);
  await expect(page.getByRole('heading', { name: 'Your drop' })).toBeVisible({ timeout: 30_000 });
  // The empty final chunk alone, a short one, and a full one; then a file that burns.
  const kept: UploadPayload[] = [
    { name: 'empty.txt', mimeType: 'text/plain', buffer: Buffer.alloc(0) },
    { name: 'notes.bin', mimeType: 'application/octet-stream', buffer: bytes(300_000, 21) },
    { name: 'full.bin', mimeType: 'application/octet-stream', buffer: bytes(CHUNK_SIZE, 22) },
  ];
  const burn: UploadPayload = {
    name: 'once.bin',
    mimeType: 'application/octet-stream',
    buffer: bytes(50_000, 23),
  };
  await upload(page, kept, { burn: false });
  await upload(page, [burn], { burn: true });

  const context = await browser.newContext();
  const received = recordTraffic(context);
  const other = await context.newPage();
  pageWatch.watch(other);
  await other.addInitScript(recordIcons);
  await openCover(other);
  await chooseImage(other, { name: picture.name, mimeType: 'image/png', buffer: picture.bytes });
  await expect(other.getByRole('heading', { name: 'Your drop' })).toBeVisible({ timeout: 30_000 });
  for (const file of [...kept, burn]) {
    const got = await download(other, file.name);
    expect(sha256(got.bytes), file.name).toBe(sha256(file.buffer));
  }
  const burned = fileRow(other, burn.name);
  if (browserName === 'webkit')
    await burned.getByRole('button', { name: `Dismiss ${burn.name}` }).click();
  await expect(burned).toHaveCount(0);

  // The sender deletes a file.
  await fileRow(page, 'notes.bin').getByRole('button', { name: 'Delete notes.bin' }).click();
  await page
    .getByRole('dialog', { name: `Delete “${isolated('notes.bin')}”?` })
    .getByRole('button', { name: 'Delete', exact: true })
    .click();
  await expect(page.getByText(`Deleted “${isolated('notes.bin')}”`)).toBeVisible();

  const requests = [...sent, ...received];
  const paths = requests.map((request) => new URL(request.url()).pathname);
  expect(paths.filter((path) => coverName(path) === null)).toEqual([]);
  const used = new Set(paths.map(coverName));
  for (const route of Object.keys(COVER_ROUTES)) {
    if (route === 'upload' || route === 'files') continue; // a cancel, and the batch delete
    expect([...used], route).toContain(route);
  }

  const lengths = [...kept, burn].map(({ buffer }) => pngChunkLength(buffer.length + TAG_BYTES));
  let puts = 0;
  let gets = 0;
  for (const request of requests) {
    const path = new URL(request.url()).pathname;
    const name = coverName(path);
    const headers = await request.allHeaders();
    expect(Object.keys(headers), path).not.toContain('x-upload-key');
    if (name === 'keyCheck' || name === 'uploads' || name === 'uploadComplete') {
      expect(Object.keys(headers), path).toContain(COVER_API.keyHeader);
    }
    if (name === 'uploadChunk') {
      expect(request.method()).toBe('PUT');
      expect(headers['content-type'], path).toBe('image/png');
      const body = request.postDataBuffer();
      expect(isPng(body), path).toBe(true);
      expect(lengths, path).toContain(body?.length);
      puts++;
    } else if (name === 'fileChunk') {
      const response = await request.response();
      expect(response?.headers()['content-type'], path).toBe('image/png');
      const body = await response?.body();
      expect(isPng(body), path).toBe(true);
      expect(lengths, path).toContain(body?.length);
      gets++;
    } else if (name !== 'page' && name !== 'download' && name !== null) {
      const type = (await request.response())?.headers()['content-type'];
      if (type !== undefined) expect(type, path).toMatch(/^application\/json/);
    }
  }
  expect(puts).toBeGreaterThanOrEqual(4);
  expect(gets).toBeGreaterThanOrEqual(4);
  // Drops opened, files moved both ways: the tab showed the cover's icon all along (M19).
  for (const target of [page, other]) {
    expect(await iconsOf(target)).toEqual([new URL('icon.svg', ROOT).href]);
  }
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
    bodies.push({ path: url.pathname, text: readable(response.headers(), body) });
  });
  await openCover(page);
  await chooseImage(page, await emptyDropPicture());
  await expect(after(page)).toHaveText(/\d/, { timeout: 30_000 });
  await chooseImage(page, await photo());
  await expect(after(page)).toHaveText(/\d/);

  // The app's files under both names, the cover's under their folder, the health and status
  // pages, the API's both tables, and a few guesses: what someone who found the domain might try.
  const appFiles = [
    '/app.js',
    '/styles.css',
    '/sw.js',
    '/pow-worker.js',
    '/favicon.svg',
    '/favicon-open.svg',
    '/favicon-transfer.svg',
    `/${COVER_APP_SCRIPT}`,
    `/${COVER_APP_STYLES}`,
    `/${COVER_DOWNLOAD_WORKER}`,
  ];
  const paths = [
    ...appFiles,
    '/',
    '/index.html',
    '/compress.js',
    '/compress.css',
    '/icon.svg',
    '/worker.js',
    '/cover/index.html',
    '/healthz',
    '/status',
    '/api/v1/config',
    '/api/v1/nothing',
    '/_download/x',
    `/${COVER_DOWNLOAD_SCOPE}x`,
    COVER_ROUTES.files,
    COVER_ROUTES.fileChunk('x', 0),
    COVER_ROUTES.keyCheck,
    '/robots.txt',
    '/admin',
  ];
  for (const path of paths) {
    const response = await request.get(`${COVER_URL}${path}`);
    const body = await response.body();
    bodies.push({ path, text: readable(response.headers(), body) });
    // Without the cookie, the app's files are not there; nor is any of the API but a 404.
    const name = coverName(path);
    if (appFiles.includes(path) || path.startsWith('/api/') || (name !== null && name !== 'page')) {
      expect(response.status(), path).toBe(404);
    }
  }
  const config = settingsOf(await (await request.get(ROOT)).text());
  expect(config.version).toBeUndefined();
  expect(config.kdf).toBeTruthy();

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
