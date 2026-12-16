/**
 * The tab's icon (M19): the plain logo while no drop is open, a dot once one is, and another while
 * files move, paused ones too. It goes back to the logo on Lock and on the idle lock, and nothing
 * that ends after Lock brings a dot back. Under a base path the icons lie below it. Cover mode
 * keeps the cover's icon through a whole exchange: e2e/cover.spec.ts.
 */
import type { Page, Route } from '@playwright/test';
import { IDLE_LOCK_MS } from '../web/src/ui/idle.ts';
import { SUB_URL, uploadKey } from './env.ts';
import { expect, test } from './fixtures.ts';
import {
  bytes,
  chooseFiles,
  type DownloadTimers,
  enterKey,
  expectedMode,
  fileRow,
  openDrop,
  openNewDrop,
  stopReading,
  uploadFromNode,
  uploadItems,
} from './helpers.ts';

const CLOSED = 'favicon.svg';
const OPEN = 'favicon-open.svg';
const TRANSFER = 'favicon-transfer.svg';

const CHUNK_PUT = /\/api\/v1\/uploads\/[^/]+\/chunks\/\d+$/;
const FIRST_CHUNK_GET = '**/api/v1/files/*/chunks/0';
/** What browsers log for a request that the network (or a test) failed. */
const NETWORK_FAILURE =
  /Failed to load resource|Fetch API cannot load|NetworkError|network connection|Internet connection|ERR_/;

/** The tab's icon, as the browser resolves its link. */
function tabIcon(page: Page): Promise<string> {
  return page.evaluate(() =>
    [...document.querySelectorAll<HTMLLinkElement>('link[rel~="icon"]')].map((l) => l.href).join(),
  );
}

/** Waits until the tab's icon is `name`, under the app's root (the page's own URL). */
async function expectIcon(page: Page, name: string): Promise<void> {
  const root = new URL('./', page.url());
  await expect.poll(() => tabIcon(page)).toBe(new URL(name, root).href);
}

/** Locks the drop, through the question Lock asks while files move. */
async function lockMoving(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Lock' }).click();
  await page.getByRole('button', { name: 'Lock and cancel transfers' }).click();
  await expect(page.getByRole('heading', { name: 'Open a drop' })).toBeVisible();
}

/** Whatever ended after Lock has had its turn, and left the logo as it was. */
async function staysClosed(page: Page): Promise<void> {
  await page.waitForTimeout(500);
  await expectIcon(page, CLOSED);
}

test('the logo until a drop opens, the transfer icon while an upload runs or is paused, and the logo after Lock', async ({
  page,
  pageWatch,
}) => {
  test.setTimeout(90_000);
  pageWatch.allowConsole(NETWORK_FAILURE);
  await page.goto('./');
  await expect(page.getByRole('heading', { name: 'Open a drop' })).toBeVisible();
  await expectIcon(page, CLOSED);
  await openNewDrop(page);
  await expectIcon(page, OPEN);
  await enterKey(page, uploadKey());

  // Running: its chunk held.
  const held: Route[] = [];
  const hold = (route: Route): void => {
    held.push(route);
  };
  await page.route(CHUNK_PUT, hold);
  await chooseFiles(page, [
    { name: 'running.bin', mimeType: 'application/octet-stream', buffer: bytes(1000, 41) },
  ]);
  const running = uploadItems(page).filter({ hasText: 'running.bin' });
  await expect(running).toHaveAttribute('data-state', 'running');
  await expectIcon(page, TRANSFER);
  // (Removing the handler first would continue the held chunk itself.)
  for (const route of held.splice(0)) await route.continue();
  await page.unroute(CHUNK_PUT, hold);
  await expect(running).toHaveAttribute('data-state', 'done');
  await expectIcon(page, OPEN);

  // Paused: its chunks can't get through, then Retry carries it on.
  const failing = (route: Route) => route.abort('connectionfailed');
  await page.route(CHUNK_PUT, failing);
  await chooseFiles(page, [
    { name: 'paused.bin', mimeType: 'application/octet-stream', buffer: bytes(1000, 42) },
  ]);
  const paused = uploadItems(page).filter({ hasText: 'paused.bin' });
  await expect(paused).toHaveAttribute('data-state', 'paused', { timeout: 20_000 });
  await expectIcon(page, TRANSFER);
  await page.unroute(CHUNK_PUT, failing);
  await paused.getByRole('button', { name: 'Retry upload: paused.bin' }).click();
  await expect(paused).toHaveAttribute('data-state', 'done', { timeout: 30_000 });
  await expectIcon(page, OPEN);

  // Lock with an upload running: the logo, and the cancelled upload doesn't bring a dot back.
  await page.route(CHUNK_PUT, hold);
  await chooseFiles(page, [
    { name: 'cancelled.bin', mimeType: 'application/octet-stream', buffer: bytes(1000, 43) },
  ]);
  await expectIcon(page, TRANSFER);
  await expect.poll(() => held.length).toBe(1);
  await lockMoving(page);
  await expectIcon(page, CLOSED);
  for (const route of held) await route.abort().catch(() => undefined);
  await staysClosed(page);

  // Lock with nothing moving: the logo too.
  await openNewDrop(page);
  await expectIcon(page, OPEN);
  await page.getByRole('button', { name: 'Lock' }).click();
  await expect(page.getByRole('heading', { name: 'Open a drop' })).toBeVisible();
  await expectIcon(page, CLOSED);
});

test('the transfer icon while a download runs, and the logo after Lock however the download ends', async ({
  page,
  pageWatch,
}) => {
  // Firefox's own words when the worker fails the download that Lock ended: expected here.
  pageWatch.allowConsole(/A ServiceWorker intercepted the request and encountered an unexpected/);
  const file = { name: 'icon-download.bin', buffer: bytes(100_000, 44) };
  const password = await uploadFromNode([file], { burn: false });
  await openDrop(page, password);
  await expectIcon(page, OPEN);
  const row = fileRow(page, file.name);
  const held: Route[] = [];
  await page.route(FIRST_CHUNK_GET, (route) => {
    held.push(route);
  });

  await row.getByRole('button', { name: `Download ${file.name}` }).click();
  await expect(row).toHaveAttribute('data-state', 'downloading');
  await expect.poll(() => held.length).toBe(1);
  await expectIcon(page, TRANSFER);
  for (const route of held.splice(0)) await route.continue();
  await expect(row).toHaveAttribute('data-state', 'done');
  await expectIcon(page, OPEN);

  // Locked mid-download: the download ends after the view is gone, and says nothing.
  await row.getByRole('button', { name: `Download ${file.name}` }).click();
  await expect.poll(() => held.length).toBe(1);
  await expectIcon(page, TRANSFER);
  await lockMoving(page);
  await expectIcon(page, CLOSED);
  for (const route of held) await route.continue().catch(() => undefined);
  await staysClosed(page);
});

test('the transfer icon while the browser has stopped reading a streamed download', async ({
  page,
  browserName,
  pageWatch,
}) => {
  test.skip(expectedMode(browserName) === 'blob', 'a Blob download never waits for the browser');
  // Firefox's own words when the worker fails the download it was serving: expected here.
  pageWatch.allowConsole(/A ServiceWorker intercepted the request and encountered an unexpected/);
  const file = { name: 'icon-stopped.bin', buffer: bytes(100_000, 45) };
  const password = await uploadFromNode([file], { burn: true });
  const timers = () =>
    page.evaluate(() => (window as unknown as { e2eTimers: () => DownloadTimers }).e2eTimers());
  await page.addInitScript(stopReading);
  await openDrop(page, password);
  const row = fileRow(page, file.name);
  await row.getByRole('button', { name: `Download ${file.name}` }).click();
  await expect.poll(timers).toEqual({ waiting: 1, keepAlive: 1 });
  await expectIcon(page, TRANSFER);
  await row.getByRole('button', { name: `Cancel download: ${file.name}` }).click();
  await expect(row).toHaveAttribute('data-state', 'idle');
  await expectIcon(page, OPEN);
});

test('the idle lock brings back the logo', async ({ page }) => {
  await page.clock.install();
  await openNewDrop(page);
  await expectIcon(page, OPEN);
  await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 1_000);
  // The page checks its idle clock every 5 s.
  await page.clock.runFor(IDLE_LOCK_MS + 65_000);
  await expect(page.getByRole('heading', { name: 'Open a drop' })).toBeVisible();
  await expectIcon(page, CLOSED);
});

test.describe('under a base path', () => {
  test.use({ baseURL: SUB_URL });

  test('every icon lies below it', async ({ page }) => {
    await page.goto('./');
    await expect(page.getByRole('heading', { name: 'Open a drop' })).toBeVisible();
    await expect.poll(() => tabIcon(page)).toBe(`${SUB_URL}${CLOSED}`);
    await openNewDrop(page);
    await expect.poll(() => tabIcon(page)).toBe(`${SUB_URL}${OPEN}`);
    await enterKey(page, uploadKey('sub'));
    const held: Route[] = [];
    await page.route(CHUNK_PUT, (route) => {
      held.push(route);
    });
    await chooseFiles(page, [
      { name: 'below.bin', mimeType: 'application/octet-stream', buffer: bytes(1000, 46) },
    ]);
    await expect.poll(() => tabIcon(page)).toBe(`${SUB_URL}${TRANSFER}`);
    await expect.poll(() => held.length).toBe(1);
    await lockMoving(page);
    await expect.poll(() => tabIcon(page)).toBe(`${SUB_URL}${CLOSED}`);
    for (const route of held) await route.abort().catch(() => undefined);
  });
});
