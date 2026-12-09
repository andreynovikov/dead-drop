import { readFileSync } from 'node:fs';
import type { Page, Route } from '@playwright/test';
import { CLOSED_URL, NGINX, serverLogPath, uploadKey } from './env.ts';
import { expect, test } from './fixtures.ts';
import {
  bytes,
  chooseFiles,
  enterKey,
  fileList,
  fileRow,
  isolated,
  openDrop,
  openNewDrop,
  passwordInput,
  uploadFromNode,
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

test('a page leaving for the back/forward cache locks first, leaving no dialog or toast of the drop', async ({
  page,
}) => {
  const password = await uploadFromNode(
    [
      { name: 'gone-soon.txt', buffer: bytes(100, 7) },
      { name: 'still-here.txt', buffer: bytes(100, 8) },
    ],
    { burn: false },
  );
  await page.clock.install();
  await openDrop(page, password);
  await enterKey(page, uploadKey());
  // A toast that names a file, and a question that names another and could still delete it.
  await fileRow(page, 'gone-soon.txt')
    .getByRole('button', { name: 'Delete gone-soon.txt' })
    .click();
  await page.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(page.getByText(`Deleted “${isolated('gone-soon.txt')}”`)).toBeVisible();
  // Toasts go after 5 s: the clock stops, so this one is still up when the page leaves.
  await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 100);
  await fileRow(page, 'still-here.txt')
    .getByRole('button', { name: 'Delete still-here.txt' })
    .click();
  await expect(
    page.getByRole('dialog', { name: `Delete “${isolated('still-here.txt')}”?` }),
  ).toBeVisible();

  // What a browser dispatches as it puts the page in its back/forward cache. (Playwright's
  // browsers keep no page there; the next test makes Chromium do it.)
  await page.evaluate(() =>
    window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })),
  );
  await expect(page.getByRole('heading', { name: 'Open a drop' })).toBeVisible();
  await expect(page.getByText('Drop locked. Its keys were cleared from this page.')).toBeVisible();
  await expect(page.locator('dialog')).toHaveCount(0);
  expect(await page.content()).not.toMatch(/gone-soon|still-here/);

  // The question was dismissed, not answered.
  await page.clock.resume();
  await openDrop(page, password);
  await expect(fileRow(page, 'still-here.txt')).toBeVisible();
});

test('Back to a drop left open brings it back locked, in Chromium with its back/forward cache on', async ({
  browserName,
  playwright,
  isMobile,
  launchOptions,
  baseURL,
  pageWatch,
}) => {
  test.skip(
    browserName !== 'chromium' || isMobile,
    'Playwright’s Firefox and WebKit keep no page in the back/forward cache; one Chromium is enough',
  );
  const password = await uploadFromNode([{ name: 'cached-name.txt', buffer: bytes(100, 9) }], {
    burn: false,
  });
  // Playwright turns the cache off, and its headless shell has none: a full Chromium, cache on.
  const browser = await playwright.chromium.launch({
    ...launchOptions,
    channel: 'chromium',
    ignoreDefaultArgs: ['--disable-back-forward-cache'],
  });
  try {
    const context = await browser.newContext({ baseURL, ignoreHTTPSErrors: NGINX });
    const page = await context.newPage();
    pageWatch.watch(page);
    await openDrop(page, password);
    await expect(fileRow(page, 'cached-name.txt')).toBeVisible();
    await page.evaluate(() => {
      document.documentElement.dataset.left = 'yes';
    });

    // Off to another page (the server without keys: its page names its favicon, so none 404s).
    await page.goto(CLOSED_URL);
    // A page restored from the cache fires no load event.
    await page.goBack({ waitUntil: 'commit' });
    // The same document, so it came from the cache rather than the server.
    await expect(page.locator('html[data-left="yes"]')).toHaveCount(1);
    await expect(page.getByRole('heading', { name: 'Open a drop' })).toBeVisible();
    await expect(
      page.getByText('Drop locked. Its keys were cleared from this page.'),
    ).toBeVisible();
    expect(await page.content()).not.toContain('cached-name');
    await pageWatch.closeContext(context);
  } finally {
    await browser.close();
  }
});

const MINUTE = 60_000;
/** The page checks its idle clock every 5 s, so the lock comes up to that long after the limit. */
const PAST_LIMIT = MINUTE + 5_000;
const IDLE_LOCKED =
  'Drop locked after 15 minutes without use. Its keys were cleared from this page.';

/** Makes the page hidden or visible as far as the page can tell, as a switch of tabs would. */
async function setVisibility(page: Page, state: 'hidden' | 'visible'): Promise<void> {
  await page.evaluate((value) => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => value });
    document.dispatchEvent(new Event('visibilitychange'));
  }, state);
}

test('a drop nobody uses for 15 minutes locks itself, hidden or not, and input puts that off', async ({
  page,
}) => {
  const password = await uploadFromNode([{ name: 'idle-name.txt', buffer: bytes(100, 10) }], {
    burn: false,
  });
  await page.clock.install();
  await openDrop(page, password);
  await expect(fileRow(page, 'idle-name.txt')).toBeVisible();
  // From here, time passes only on demand.
  await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 1_000);
  const drop = page.getByRole('heading', { name: 'Your drop' });

  await page.clock.runFor(14 * MINUTE);
  await expect(drop).toBeVisible();
  await page.keyboard.press('Shift');
  await page.clock.runFor(14 * MINUTE);
  await expect(drop).toBeVisible();
  await page.getByRole('button', { name: 'Refresh the file list' }).click();

  // The tab goes to the background: the clock goes on.
  await setVisibility(page, 'hidden');
  await page.clock.runFor(14 * MINUTE);
  await expect(drop).toBeVisible();
  await page.clock.runFor(PAST_LIMIT);
  await expect(page.getByRole('heading', { name: 'Open a drop' })).toBeVisible();
  expect(await page.content()).not.toContain('idle-name');
  // Its message waits for the user, rather than come and go unseen.
  await page.clock.runFor(MINUTE);
  await expect(page.getByText(IDLE_LOCKED)).toHaveCount(0);
  await setVisibility(page, 'visible');
  await expect(page.getByText(IDLE_LOCKED)).toBeVisible();
});

test('an upload in progress keeps an idle drop open, and the 15 minutes start when it ends', async ({
  page,
}) => {
  await page.clock.install();
  await openNewDrop(page);
  await enterKey(page, uploadKey());
  const held: Route[] = [];
  await page.route(CHUNK_PUT, (route) => {
    held.push(route);
  });
  await chooseFiles(page, [
    { name: 'slow.bin', mimeType: 'application/octet-stream', buffer: bytes(1000, 12) },
  ]);
  const item = uploadItems(page).first();
  await expect(item).toHaveAttribute('data-state', 'running');
  await expect.poll(() => held.length).toBe(1);
  await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 1_000);
  const drop = page.getByRole('heading', { name: 'Your drop' });

  await page.clock.runFor(20 * MINUTE);
  await expect(drop).toBeVisible();
  await expect(item).toHaveAttribute('data-state', 'running');
  for (const route of held) await route.continue();
  await expect(item).toHaveAttribute('data-state', 'done');

  await page.clock.runFor(14 * MINUTE);
  await expect(drop).toBeVisible();
  await page.clock.runFor(PAST_LIMIT);
  await expect(page.getByRole('heading', { name: 'Open a drop' })).toBeVisible();
});

test('after a sleep past 15 minutes, the first key or a return to the tab locks the drop', async ({
  page,
}) => {
  const password = await uploadFromNode([{ name: 'kept-awake.txt', buffer: bytes(100, 13) }], {
    burn: false,
  });
  await page.clock.install();
  await openDrop(page, password);
  await fileRow(page, 'kept-awake.txt')
    .getByRole('button', { name: 'Delete kept-awake.txt' })
    .focus();
  // The key would reach the button even once it left the page: the browser picks an event's
  // path before it dispatches. A handler of the drop's that listened for keys would then run.
  await page.evaluate(() => {
    document.activeElement?.addEventListener('keydown', () => {
      document.documentElement.dataset.reached = 'yes';
    });
  });
  const now = await page.evaluate(() => Date.now());
  await page.clock.pauseAt(now + 1_000);
  // The device slept for 20 minutes: the clock moved on, and no timer has run since.
  await page.clock.setSystemTime(now + 20 * MINUTE);

  // Enter, on the focused Delete button.
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', { name: 'Open a drop' })).toBeVisible();
  await expect(page.getByText(IDLE_LOCKED)).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.locator('html[data-reached]')).toHaveCount(0);
  expect(await page.content()).not.toContain('kept-awake');

  await page.clock.resume();
  await openDrop(page, password);
  await expect(fileRow(page, 'kept-awake.txt')).toBeVisible();

  // A phone froze the tab in the background for 20 minutes; it comes back into view.
  await setVisibility(page, 'hidden');
  const later = await page.evaluate(() => Date.now());
  await page.clock.pauseAt(later + 1_000);
  await page.clock.setSystemTime(later + 20 * MINUTE);
  await setVisibility(page, 'visible');
  await expect(page.getByRole('heading', { name: 'Open a drop' })).toBeVisible();
  await expect(page.getByText(IDLE_LOCKED)).toBeVisible();
});
