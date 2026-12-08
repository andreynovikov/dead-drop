import { readFileSync } from 'node:fs';
import type { Route } from '@playwright/test';
import { serverLogPath, uploadKey } from './env.ts';
import { expect, test } from './fixtures.ts';
import {
  bytes,
  chooseFiles,
  enterKey,
  fileList,
  openDrop,
  openNewDrop,
  passwordInput,
  uploadItems,
} from './helpers.ts';

const CHUNK_PUT = /\/api\/v1\/uploads\/[^/]+\/chunks\/\d+$/;

test('while files upload, a queued file can be cancelled, and Lock and leaving ask first', async ({
  page,
}) => {
  await openNewDrop(page);
  await enterKey(page, uploadKey());

  // Hold every chunk PUT, so the first file stays mid-upload.
  const held: Route[] = [];
  await page.route(CHUNK_PUT, (route) => {
    held.push(route);
  });
  const released: string[] = [];
  page.on('request', (req) => {
    if (req.method() === 'DELETE') released.push(new URL(req.url()).pathname);
  });

  await chooseFiles(page, [
    { name: 'first.bin', mimeType: 'application/octet-stream', buffer: bytes(1000, 3) },
    { name: 'second.bin', mimeType: 'application/octet-stream', buffer: bytes(1000, 4) },
  ]);
  const [first, second] = [uploadItems(page).nth(0), uploadItems(page).nth(1)];
  await expect(first).toHaveAttribute('data-state', 'running');
  await expect(second).toHaveAttribute('data-state', 'queued');
  await expect.poll(() => held.length).toBe(1);

  // A queued file is cancelled without touching the server.
  await second.getByRole('button', { name: 'Cancel upload: second.bin' }).click();
  await expect(second).toHaveAttribute('data-state', 'cancelled');
  await expect(second.getByText('Cancelled')).toBeVisible();

  // Leaving the page asks first.
  const dialog = page.waitForEvent('dialog');
  await page.close({ runBeforeUnload: true });
  const shown = await dialog;
  expect(shown.type()).toBe('beforeunload');
  await shown.dismiss();
  await expect(first).toHaveAttribute('data-state', 'running');

  // Lock asks too; cancelling the question keeps everything as it was.
  await page.getByRole('button', { name: 'Lock' }).click();
  const confirm = page.getByRole('dialog', { name: 'Lock this drop?' });
  await expect(
    confirm.getByText('Uploads and downloads in progress will be cancelled.'),
  ).toBeVisible();
  await confirm.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(confirm).toBeHidden();
  await expect(first).toHaveAttribute('data-state', 'running');

  // Confirming cancels the upload, releases it on the server and locks the drop.
  await page.getByRole('button', { name: 'Lock' }).click();
  await page.getByRole('button', { name: 'Lock and cancel transfers' }).click();
  await expect(page.getByRole('heading', { name: 'Open a drop' })).toBeVisible();
  await expect.poll(() => released).toEqual([expect.stringMatching(/^\/api\/v1\/uploads\/[^/]+$/)]);
  for (const route of held) await route.abort().catch(() => undefined);
});

test('leaving the page releases the upload it was sending, so it holds no quota', async ({
  page,
}) => {
  // A size no other upload has (one per worker): the server logs the release with it.
  const size = 1_200_000 + test.info().workerIndex;
  const releasedLine = new RegExp(
    `"event":"upload\\.aborted","reason":"cancelled","bytes":${size}\\}`,
  );
  const log = () => readFileSync(serverLogPath('main'), 'utf8');
  await openNewDrop(page);
  await enterKey(page, uploadKey());
  const held: Route[] = [];
  await page.route(CHUNK_PUT, (route) => {
    held.push(route);
  });
  await chooseFiles(page, [
    { name: 'left.bin', mimeType: 'application/octet-stream', buffer: bytes(size, 6) },
  ]);
  await expect(uploadItems(page).first()).toHaveAttribute('data-state', 'running');
  await expect.poll(() => held.length).toBe(1);
  expect(log()).not.toMatch(releasedLine);

  // The user closes the tab and confirms; the page sends the release as it goes. (Leaving by
  // navigation sends it too, but Playwright's WebKit drops a request that is intercepted, as
  // `page.route` makes every request, once its page is gone.)
  page.on('dialog', (dialog) => void dialog.accept());
  await page.close({ runBeforeUnload: true });
  await expect.poll(log).toMatch(releasedLine);
});

test('the list refreshes by itself every 20 seconds while the page is visible', async ({
  page,
  browser,
  pageWatch,
}) => {
  // The watcher's clock is fake, so 20 s pass on demand.
  const watcherContext = await browser.newContext();
  const watcher = await watcherContext.newPage();
  pageWatch.watch(watcher);
  await watcher.clock.install();

  const password = await openNewDrop(page);
  await openDrop(watcher, password);
  await expect(watcher.getByText('No files yet.', { exact: false })).toBeVisible();
  // Until paused, the fake clock runs in real time, so a slow upload below would use up the
  // 20 s. Pause it 1 s from now: the timer started a little (well under 2 s) before that.
  await watcher.clock.pauseAt((await watcher.evaluate(() => Date.now())) + 1_000);

  await enterKey(page, uploadKey());
  await chooseFiles(page, [
    { name: 'fresh.txt', mimeType: 'text/plain', buffer: Buffer.from('new') },
  ]);
  await expect(fileList(page).getByText('fresh.txt')).toBeVisible();

  await watcher.clock.fastForward(17_000); // 18 s and a little: not yet
  await expect(fileList(watcher).getByText('fresh.txt')).toBeHidden();
  await watcher.clock.fastForward(2_000); // 20 s and a little
  await expect(fileList(watcher).getByText('fresh.txt')).toBeVisible();
  await expect(watcher.getByText(/^1 file · /)).toBeVisible();
  await pageWatch.closeContext(watcherContext);
});

test('Cancel while opening a drop returns to the password field', async ({ page }) => {
  await page.goto('/');
  // Hold the session request, so opening stays in progress.
  await page.route('**/api/v1/session', () => undefined);
  await passwordInput(page).fill('violet kettle fjord 42');
  await page.getByRole('button', { name: 'Open drop' }).click();
  await expect(page.getByText('Opening the drop')).toBeVisible();
  await expect(page.locator('.step[data-step="keys"]')).toHaveAttribute('data-state', 'done');
  await expect(page.locator('.step[data-step="pow"]')).toHaveAttribute('data-state', 'done');

  await page.getByRole('button', { name: 'Cancel' }).click();
  await expect(page.getByRole('button', { name: 'Open drop' })).toBeEnabled();
  await expect(page.getByText('Opening the drop')).toBeHidden();
  await expect(passwordInput(page)).toHaveValue('violet kettle fjord 42');
  await expect(page.getByRole('heading', { name: 'Your drop' })).toBeHidden();
});
