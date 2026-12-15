/**
 * The app under a base path (DD_BASE_PATH), on the `sub` server: the same build as at the root,
 * with every URL the page requests (assets, the PoW worker, the API, the download worker and its
 * download URLs) staying below the base path, and nothing answered outside it.
 */
import { readFile } from 'node:fs/promises';
import type { BrowserContext } from '@playwright/test';
import { SUB_BASE_PATH, SUB_ORIGIN, SUB_URL, serverLogPath, uploadKey } from './env.ts';
import { expect, test } from './fixtures.ts';
import { bytes, download, enterKey, openDrop, openNewDrop, sha256, upload } from './helpers.ts';

test.use({ baseURL: SUB_URL });

const MiB = 1024 * 1024;
const FILES = [
  { name: 'under a base path.txt', mimeType: 'text/plain', buffer: Buffer.from('hello, /tools\n') },
  // Two chunks; over the e2e Blob warning threshold (4 MiB).
  {
    name: 'Отчёт — два куска.bin',
    mimeType: 'application/octet-stream',
    buffer: bytes(5 * MiB + 1, 4),
  },
];

test('upload and download work under a base path, and every request stays below it', async ({
  page,
  browser,
  browserName,
  pageWatch,
}) => {
  const requested: URL[] = [];
  const record = (context: BrowserContext): void => {
    context.on('request', (req) => {
      const url = new URL(req.url());
      if (url.protocol === 'http:' || url.protocol === 'https:') requested.push(url);
    });
  };
  record(page.context());

  // The base path without its slash redirects to the app, whose relative URLs then resolve.
  await page.goto(SUB_URL.slice(0, -1));
  expect(page.url()).toBe(SUB_URL);
  await expect(page.locator('#app')).toHaveAttribute('data-ready', 'true');

  const password = await openNewDrop(page);
  await enterKey(page, uploadKey('sub'));
  await upload(page, FILES, { burn: false });
  // Storage belongs to the whole origin, so the remembered key is filed under the base path.
  expect(await page.evaluate(() => Object.keys(localStorage))).toEqual([
    `dead-drop:upload-key:${SUB_BASE_PATH}/`,
  ]);

  // A second browser downloads: streamed through the worker (scope <base>/_download/), or a Blob.
  const context = await browser.newContext();
  record(context);
  const reader = await context.newPage();
  pageWatch.watch(reader);
  await openDrop(reader, password);
  const mode = browserName === 'webkit' ? 'blob' : 'stream';
  await expect(reader.locator('#app')).toHaveAttribute('data-download', mode);
  for (const file of FILES) {
    const saved = await download(reader, file.name, {
      expectWarning: mode === 'blob' && file.buffer.length > 4 * MiB,
    });
    expect(sha256(saved.bytes)).toBe(sha256(file.buffer));
  }
  // Still streaming: a worker that failed to start a download would have fallen back to a Blob.
  await expect(reader.locator('#app')).toHaveAttribute('data-download', mode);
  if (mode === 'stream') {
    const scopes = await reader.evaluate(async () =>
      (await navigator.serviceWorker.getRegistrations()).map((r) => r.scope),
    );
    expect(scopes).toEqual([`${SUB_URL}_download/`]);
  }
  await pageWatch.closeContext(context);

  const paths = requested.map((url) => url.pathname);
  for (const path of paths) {
    expect(path === SUB_BASE_PATH || path.startsWith(`${SUB_BASE_PATH}/`), path).toBe(true);
  }
  for (const asset of ['app.js', 'styles.css', 'favicon.svg', 'pow-worker.js']) {
    expect(paths).toContain(`${SUB_BASE_PATH}/${asset}`);
  }
  expect(paths).toContain(`${SUB_BASE_PATH}/api/v1/session`);

  // Nothing the server logged names the password or a file.
  const log = await readFile(serverLogPath('sub'), 'utf8');
  for (const secret of [password, ...FILES.map((f) => f.name)]) {
    expect(log.includes(secret), secret).toBe(false);
  }
});

test('nothing is answered outside the base path', async ({ request }) => {
  const origin = SUB_ORIGIN;
  // As a visitor's request arrives, through a proxy: the root's /healthz answers only the machine
  // itself, for Docker's health check (M18), and the plain and bundle modes ask from it.
  const headers = { 'x-real-ip': '203.0.113.9' };
  for (const path of ['/', '/app.js', '/healthz', '/api/v1/config', `${SUB_BASE_PATH}x/`]) {
    expect((await request.get(`${origin}${path}`, { headers })).status(), path).toBe(404);
  }
  const config = await request.get(`${SUB_URL}api/v1/config`);
  expect(config.ok()).toBe(true);
  expect(((await config.json()) as { uploadsEnabled: boolean }).uploadsEnabled).toBe(true);
});
