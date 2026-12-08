import type { Route } from '@playwright/test';
import { CLOSED_URL, uploadKey } from './env.ts';
import { expect, test } from './fixtures.ts';
import {
  bytes,
  chooseFiles,
  download,
  enterKey,
  fileList,
  fileRow,
  keyInput,
  openNewDrop,
  passwordInput,
  uploadItems,
} from './helpers.ts';

/** What browsers log for a request that the network (or a test) failed. */
const NETWORK_FAILURE =
  /Failed to load resource|Fetch API cannot load|NetworkError|network connection|Internet connection|ERR_/;

test('generate → open → upload three files → the list shows their decrypted names', async ({
  page,
  pageWatch,
}) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Generate' }).click();
  await expect(passwordInput(page)).toHaveAttribute('type', 'text');
  const password = await passwordInput(page).inputValue();
  await pageWatch.screenshot(page, 'unlock');

  const requests: string[] = [];
  const urls: string[] = [];
  const created: unknown[] = [];
  page.on('request', (req) => {
    urls.push(req.url());
    const call = `${req.method()} ${new URL(req.url()).pathname}`;
    requests.push(call);
    if (call === 'POST /api/v1/uploads') created.push(req.postDataJSON());
  });
  await page.getByRole('button', { name: 'Open drop' }).click();
  await expect(page.getByRole('heading', { name: 'Your drop' })).toBeVisible({ timeout: 30_000 });
  // The proof of work ran in the worker.
  expect(requests).toContain('GET /pow-worker.js');
  await expect(page.getByText('No files yet.', { exact: false })).toBeVisible();

  await enterKey(page, uploadKey());
  // Expiry and burn apply to the batch: 1 hour, burn left on (the default).
  await expect(page.getByLabel('Delete after the first download')).toBeChecked();
  await expect(page.getByRole('radio', { name: '1 day' })).toBeChecked();
  await page.getByRole('radio', { name: '1 hour' }).check();
  await expect(page.getByRole('radio', { name: '1 hour' })).toBeChecked();
  const files = [
    { name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('hello from e2e\n') },
    { name: 'Отчёт 2026 — final.pdf', mimeType: 'application/pdf', buffer: bytes(300_000, 7) },
    // Two chunks (4 MiB + 1 MiB): progress moves through more than one PUT.
    { name: 'photo 🎉.bin', mimeType: 'application/octet-stream', buffer: bytes(5 << 20, 9) },
  ];
  await chooseFiles(page, files);

  await expect(uploadItems(page)).toHaveCount(3);
  for (const item of await uploadItems(page).all()) {
    await expect(item).toHaveAttribute('data-state', 'done', { timeout: 60_000 });
    await expect(item.getByText('Uploaded')).toBeVisible();
  }
  const list = fileList(page);
  for (const file of files) {
    await expect(list.getByText(file.name, { exact: true })).toBeVisible();
  }
  await expect(list.locator('.file-row')).toHaveCount(3);
  await expect(page.getByText(/^3 files · /)).toBeVisible();
  expect(created).toHaveLength(3);
  for (const body of created) expect(body).toMatchObject({ ttlSeconds: 3600, burn: true });

  // Secrets travel in headers and bodies, never in URLs.
  for (const url of urls) {
    expect(url).not.toContain(uploadKey());
    expect(url).not.toContain(password.replaceAll('-', ''));
    expect(url).not.toContain(password.slice(0, 9));
  }
  await pageWatch.screenshot(page, 'drop');
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.waitForTimeout(500); // let the colour transitions (0.15 s) finish before the shot
  await pageWatch.screenshot(page, 'drop-dark');
  await page.emulateMedia({ colorScheme: 'light' });

  // Lock forgets the drop and returns to the unlock view, with an empty password field.
  await page.getByRole('button', { name: 'Lock' }).click();
  await expect(page.getByRole('heading', { name: 'Open a drop' })).toBeVisible();
  await expect(passwordInput(page)).toHaveValue('');
  await expect(page.getByText('Drop locked.', { exact: false })).toBeVisible();
});

test('a custom password shorter than 12 characters is refused before any request', async ({
  page,
}) => {
  await page.goto('/');
  const api: string[] = [];
  page.on('request', (req) => {
    if (new URL(req.url()).pathname.startsWith('/api/')) api.push(req.url());
  });
  await passwordInput(page).fill('short pass');
  await page.getByRole('button', { name: 'Open drop' }).click();
  await expect(
    page.getByText('Custom passwords need at least 12 characters.', { exact: false }),
  ).toBeVisible();
  await expect(passwordInput(page)).toHaveAttribute('aria-invalid', 'true');

  // Long enough, but on the common list (review L9).
  await passwordInput(page).fill('Password1234');
  await page.getByRole('button', { name: 'Open drop' }).click();
  await expect(
    page.getByText('That password is too easy to guess', { exact: false }),
  ).toBeVisible();

  await passwordInput(page).fill('');
  await page.getByRole('button', { name: 'Open drop' }).click();
  await expect(page.getByText('Enter the drop’s password', { exact: false })).toBeVisible();

  await expect(page.getByRole('heading', { name: 'Your drop' })).toBeHidden();
  expect(api).toEqual([]);
});

test('an invalid upload key gets a clear message, on the field and on the upload', async ({
  page,
  pageWatch,
}) => {
  pageWatch.allowStatus(403);
  await openNewDrop(page);
  await keyInput(page).fill(`ddk_${'A'.repeat(43)}`);
  await keyInput(page).blur();
  const message = page.getByText('This upload key isn’t valid.');
  await expect(message).toBeVisible();
  await expect(keyInput(page)).toHaveAttribute('aria-invalid', 'true');

  await chooseFiles(page, [{ name: 'a.txt', mimeType: 'text/plain', buffer: Buffer.from('a') }]);
  const item = uploadItems(page).first();
  await expect(item).toHaveAttribute('data-state', 'failed');
  await expect(item).toHaveAttribute('data-error', 'KEY_INVALID');
  await expect(item.getByText('This upload key isn’t valid.')).toBeVisible();
  await expect(fileList(page).locator('.file-row')).toHaveCount(0);
});

test('a drop password pasted into the key field never leaves the page', async ({ page }) => {
  const password = await openNewDrop(page);
  const sentKeys: string[] = [];
  page.on('request', (req) => {
    const key = req.headers()['x-upload-key'];
    if (key !== undefined) sentKeys.push(key);
  });

  // The page's own "Copy" button, then a paste into the wrong field: the likely mistake.
  await keyInput(page).fill(password.toLowerCase());
  await keyInput(page).blur();
  await expect(
    page.getByText('That’s a drop password, not an upload key. It wasn’t sent.'),
  ).toBeVisible();
  await expect(keyInput(page)).toHaveAttribute('aria-invalid', 'true');
  await chooseFiles(page, [{ name: 'a.txt', mimeType: 'text/plain', buffer: Buffer.from('a') }]);
  await expect(uploadItems(page)).toHaveCount(0);

  await keyInput(page).fill('not a key at all');
  await keyInput(page).blur();
  await expect(page.getByText('That isn’t an upload key: keys start with “ddk_”.')).toBeVisible();

  // A real key still goes through, so the check above didn't simply break the field.
  await enterKey(page, uploadKey());
  expect(sentKeys).toEqual([uploadKey()]);
});

test('choosing files without a key asks for one', async ({ page }) => {
  await openNewDrop(page);
  await chooseFiles(page, [{ name: 'a.txt', mimeType: 'text/plain', buffer: Buffer.from('a') }]);
  await expect(page.getByText('Enter your upload key to upload files.')).toBeVisible();
  await expect(uploadItems(page)).toHaveCount(0);
});

test('the upload key is remembered on this device until it is forgotten', async ({ page }) => {
  await openNewDrop(page);
  await enterKey(page, uploadKey());

  await openNewDrop(page); // a reload: the drop is gone, the key stays
  await expect(keyInput(page)).toHaveValue(uploadKey());
  await expect(page.getByText(/^Key accepted/)).toBeVisible();

  await page.getByRole('button', { name: 'Forget key' }).click();
  await expect(keyInput(page)).toHaveValue('');
  await expect(page.getByText('Upload key forgotten on this device.')).toBeVisible();
  expect(await page.evaluate(() => Object.keys(localStorage))).toEqual([]);

  await openNewDrop(page);
  await expect(keyInput(page)).toHaveValue('');
});

test('an upload that loses the network pauses, and carries on once back online, or on Retry', async ({
  page,
  context,
  pageWatch,
}) => {
  test.setTimeout(90_000);
  pageWatch.allowConsole(NETWORK_FAILURE);
  await openNewDrop(page);
  await enterKey(page, uploadKey());
  // Each upload started, by its requestId (the same in every retry of the same start).
  const starts = new Set<string>();
  page.on('request', (req) => {
    if (req.method() === 'POST' && new URL(req.url()).pathname === '/api/v1/uploads') {
      starts.add((req.postDataJSON() as { requestId: string }).requestId);
    }
  });

  // Offline from the start: even reserving the upload waits, and the browser's online event
  // carries it on.
  await context.setOffline(true);
  const first = {
    name: 'first.bin',
    mimeType: 'application/octet-stream',
    buffer: bytes(9_000, 1),
  };
  await chooseFiles(page, [first]);
  const item = uploadItems(page).filter({ hasText: first.name });
  await expect(item).toHaveAttribute('data-state', 'paused', { timeout: 20_000 });
  await expect(item.getByText('Connection lost.', { exact: false })).toBeVisible();
  await expect(item.getByRole('button', { name: `Retry upload: ${first.name}` })).toBeVisible();
  await pageWatch.screenshot(page, 'upload-paused');
  await context.setOffline(false);
  // Well before the 30 s periodic check: the online event did it.
  await expect(item).toHaveAttribute('data-state', 'done', { timeout: 15_000 });

  // Chunks that can't get through: Retry carries on with the same upload.
  const failing = (route: Route) => route.abort('connectionfailed');
  await page.route('**/chunks/**', failing);
  const second = {
    name: 'second.bin',
    mimeType: 'application/octet-stream',
    buffer: bytes(5 * 1024 * 1024, 2),
  };
  await chooseFiles(page, [second]);
  const item2 = uploadItems(page).filter({ hasText: second.name });
  await expect(item2).toHaveAttribute('data-state', 'paused', { timeout: 20_000 });
  await page.unroute('**/chunks/**', failing);
  await item2.getByRole('button', { name: `Retry upload: ${second.name}` }).click();
  await expect(item2).toHaveAttribute('data-state', 'done', { timeout: 30_000 });
  await expect(fileRow(page, second.name)).toBeVisible();
  expect(starts.size).toBe(2); // one each: resumed, never started over
});

test('the screen stays on while a transfer runs', async ({ page }) => {
  // A stand-in for the Wake Lock API, which headless browsers don't grant: it logs how many
  // locks are held after each change.
  await page.addInitScript(() => {
    const log: number[] = [];
    let held = 0;
    Object.assign(window, { wakeLog: log });
    Object.defineProperty(navigator, 'wakeLock', {
      configurable: true,
      value: {
        request: async () => {
          log.push(++held);
          return {
            type: 'screen',
            released: false,
            release: async () => {
              log.push(--held);
            },
            addEventListener: () => undefined,
            removeEventListener: () => undefined,
          };
        },
      },
    });
  });
  const wakeLog = () => page.evaluate(() => (window as unknown as { wakeLog: number[] }).wakeLog);
  await openNewDrop(page);
  await enterKey(page, uploadKey());

  let held: Route | undefined;
  await page.route('**/chunks/**', (route) => {
    held = route;
  });
  const file = { name: 'awake.txt', mimeType: 'text/plain', buffer: bytes(2_000, 3) };
  await chooseFiles(page, [file]);
  await expect.poll(() => held !== undefined).toBe(true);
  expect(await wakeLog()).toEqual([1]);
  await held?.continue();
  await page.unroute('**/chunks/**');
  await expect(uploadItems(page).first()).toHaveAttribute('data-state', 'done');
  await expect.poll(wakeLog).toEqual([1, 0]);

  await page.getByLabel('Delete after the first download').uncheck();
  await download(page, file.name);
  await expect.poll(wakeLog).toEqual([1, 0, 1, 0]);
});

test.describe('on a server without upload keys', () => {
  test.use({ baseURL: CLOSED_URL });

  test('the drop shows an uploads-closed banner instead of the upload area', async ({
    page,
    pageWatch,
  }) => {
    await openNewDrop(page);
    await expect(page.getByText('Uploads are closed')).toBeVisible();
    await expect(page.getByText('You can still download files', { exact: false })).toBeVisible();
    await expect(keyInput(page)).toHaveCount(0);
    await expect(page.locator('input[type="file"]')).toHaveCount(0);
    await pageWatch.screenshot(page, 'uploads-closed');
  });
});
