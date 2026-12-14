import type { Download, Page, Route } from '@playwright/test';
import type { FileInfo } from '../shared/contract.ts';
import { BLOB_FOLD_BYTES } from '../web/src/core/download.ts';
import { uploadKey } from './env.ts';
import { expect, test } from './fixtures.ts';
import {
  bytes,
  dismissBurned,
  download,
  fileList,
  fileRow,
  isolated,
  openDrop,
  readDownload,
  type Saved,
  sha256,
  upload,
  uploaderWith,
  uploadFromNode,
} from './helpers.ts';

const MiB = 1024 * 1024;
const LONG_NAME = `${'quarterly-report-with-a-really-long-descriptive-name-'.repeat(3)}final.txt`;

/** Files that cover the layout's edges: empty, small, Unicode, multi-chunk, long name. */
const FILES = [
  { name: 'empty.txt', mimeType: 'text/plain', buffer: Buffer.alloc(0) },
  { name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('hello from browser A\n') },
  { name: 'Отчёт 2026 — final.pdf', mimeType: 'application/pdf', buffer: bytes(300_000, 7) },
  // 4 MiB + 1 MiB + 1: two chunks; over the e2e Blob warning threshold (4 MiB).
  { name: 'photo 🎉.bin', mimeType: 'application/octet-stream', buffer: bytes(5 * MiB + 1, 9) },
  { name: LONG_NAME, mimeType: 'text/plain', buffer: Buffer.from('long name') },
];

/** WebKit (Safari, every iOS browser) gets the Blob fallback; the others stream. */
const expectedMode = (browserName: string) => (browserName === 'webkit' ? 'blob' : 'stream');

test('a second browser downloads every file byte for byte, and keep files stay', async ({
  page,
  browser,
  browserName,
  pageWatch,
}) => {
  const { password } = await uploaderWith(browser, pageWatch, FILES, { burn: false });

  await openDrop(page, password);
  const mode = expectedMode(browserName);
  await expect(page.locator('#app')).toHaveAttribute('data-download', mode);
  for (const file of FILES) {
    await expect(fileRow(page, file.name).getByText('Kept until it expires')).toBeVisible();
    const saved = await download(page, file.name, {
      expectWarning: mode === 'blob' && file.buffer.length > 4 * MiB,
    });
    // WebKit turns spaces into underscores when it saves a Blob download (the browser's own rule).
    const savedName = browserName === 'webkit' ? saved.name.replaceAll('_', ' ') : saved.name;
    expect(savedName).toBe(file.name);
    expect(saved.bytes.length).toBe(file.buffer.length);
    expect(sha256(saved.bytes)).toBe(sha256(file.buffer));
    await expect(fileRow(page, file.name)).toHaveAttribute('data-state', 'done');
    await expect(fileRow(page, file.name).getByText('Downloaded')).toBeVisible();
  }

  // Still the same path: a stream that failed to start would have fallen back to Blob.
  await expect(page.locator('#app')).toHaveAttribute('data-download', mode);

  // Keep files survive their downloads, also after a refresh.
  await page.getByRole('button', { name: 'Refresh the file list' }).click();
  await expect(fileList(page).locator('.file-row')).toHaveCount(FILES.length);

  // The layout holds with long names on every viewport.
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);
  await pageWatch.screenshot(page, 'downloaded');
});

test('a burn file disappears from both lists after one download; a keep file stays', async ({
  page,
  browser,
  pageWatch,
}) => {
  const keep = { name: 'keep me.txt', mimeType: 'text/plain', buffer: Buffer.from('kept\n') };
  const burn = { name: 'burn after reading.txt', mimeType: 'text/plain', buffer: bytes(9_000, 3) };
  const { page: uploader, password } = await uploaderWith(browser, pageWatch, [keep], {
    burn: false,
  });
  await upload(uploader, [burn], { burn: true });
  await expect(fileRow(uploader, burn.name).getByText('Deleted after download')).toBeVisible();

  await openDrop(page, password);
  const saved = await download(page, burn.name);
  expect(sha256(saved.bytes)).toBe(sha256(burn.buffer));
  await expect(
    page.getByText(`Downloaded “${isolated(burn.name)}”. It was deleted from the drop.`),
  ).toBeVisible();
  await dismissBurned(page, burn.name);

  // The uploader's list loses it at its next refresh; the keep file stays in both.
  await uploader.getByRole('button', { name: 'Refresh the file list' }).click();
  await expect(fileRow(uploader, burn.name)).toHaveCount(0);
  await expect(fileRow(uploader, keep.name)).toBeVisible();

  for (let i = 0; i < 2; i++) {
    expect(sha256((await download(page, keep.name)).bytes)).toBe(sha256(keep.buffer));
  }
  await page.getByRole('button', { name: 'Refresh the file list' }).click();
  await expect(fileRow(page, keep.name)).toBeVisible();
  await expect(page.getByText(/^1 file · /)).toBeVisible();
});

test('"Download all" saves every file, one after another', async ({ page, browser, pageWatch }) => {
  const files = [1, 2, 3].map((n) => ({
    name: `part ${n}.bin`,
    mimeType: 'application/octet-stream',
    buffer: bytes(200_000 * n, n),
  }));
  const { password } = await uploaderWith(browser, pageWatch, files, { burn: false });
  await openDrop(page, password);

  // Each file's chunk requests, as [start, end] times: no two files may overlap.
  const spans = new Map<string, [number, number]>();
  const fileOf = (url: string) => /\/api\/v1\/files\/([^/]+)\/chunks\//.exec(url)?.[1];
  page.on('request', (req) => {
    const id = fileOf(req.url());
    if (id && !spans.has(id)) spans.set(id, [Date.now(), Number.POSITIVE_INFINITY]);
  });
  page.on('requestfinished', (req) => {
    const id = fileOf(req.url());
    const span = id ? spans.get(id) : undefined;
    if (span) span[1] = Date.now();
  });
  const saved: Promise<Saved>[] = [];
  page.on('download', (d) => saved.push(readDownload(d)));

  await page.getByRole('button', { name: 'Download all' }).click();
  for (const file of files) {
    await expect(fileRow(page, file.name)).toHaveAttribute('data-state', 'done', {
      timeout: 30_000,
    });
  }
  await expect(page.getByRole('button', { name: 'Download all' })).toBeVisible();
  await expect.poll(() => saved.length).toBe(3);
  const byName = new Map((await Promise.all(saved)).map((s) => [s.name.replaceAll('_', ' '), s]));
  for (const file of files) {
    expect(sha256(byName.get(file.name)?.bytes ?? Buffer.alloc(0))).toBe(sha256(file.buffer));
  }
  const ordered = [...spans.values()].sort((a, b) => a[0] - b[0]);
  expect(ordered).toHaveLength(3);
  for (let i = 1; i < ordered.length; i++) {
    expect(ordered[i]?.[0]).toBeGreaterThanOrEqual(ordered[i - 1]?.[1] ?? Number.NaN);
  }
});

test('deleting needs an upload key and a confirmation, for one file and for all', async ({
  page,
  browser,
  pageWatch,
}) => {
  pageWatch.allowStatus(403);
  const files = ['one.txt', 'two.txt', 'three.txt'].map((name) => ({
    name,
    mimeType: 'text/plain',
    buffer: Buffer.from(name),
  }));
  const { page: uploader, password } = await uploaderWith(browser, pageWatch, files, {
    burn: false,
  });

  // A recipient without a key is asked for one, and a wrong key is refused.
  await openDrop(page, password);
  const deleteOne = () =>
    fileRow(page, 'one.txt').getByRole('button', { name: 'Delete one.txt' }).click();
  const dialog = page.getByRole('dialog', { name: `Delete “${isolated('one.txt')}”?` });
  await deleteOne();
  await expect(
    dialog.getByText('Everyone with the password loses it.', { exact: false }),
  ).toBeVisible();
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(dialog).toHaveCount(0);
  await expect(fileRow(page, 'one.txt')).toBeVisible();

  await deleteOne();
  await dialog.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(dialog.getByText('Enter an upload key to delete.')).toBeVisible();
  // The drop's password in the key field is refused on the page, before any request.
  const sentKeys: string[] = [];
  page.on('request', (req) => {
    const key = req.headers()['x-upload-key'];
    if (key !== undefined) sentKeys.push(key);
  });
  await dialog.getByLabel('Upload key').fill(password);
  await dialog.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(
    dialog.getByText('That’s a drop password, not an upload key. It wasn’t sent.'),
  ).toBeVisible();
  expect(sentKeys).toEqual([]);
  await dialog.getByLabel('Upload key').fill(`ddk_${'B'.repeat(43)}`);
  await dialog.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(page.getByText('This upload key isn’t valid.')).toBeVisible();
  await expect(fileRow(page, 'one.txt')).toBeVisible();

  await deleteOne();
  await dialog.getByLabel('Upload key').fill(uploadKey());
  await dialog.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(page.getByText(`Deleted “${isolated('one.txt')}”`)).toBeVisible();
  await expect(fileRow(page, 'one.txt')).toHaveCount(0);

  // The uploader has a key in its upload area, so "Delete all" only asks for confirmation.
  await uploader.getByRole('button', { name: 'Refresh the file list' }).click();
  await expect(fileList(uploader).locator('.file-row')).toHaveCount(2);
  await uploader.getByRole('button', { name: 'Delete all' }).click();
  const all = uploader.getByRole('dialog', { name: 'Delete every file?' });
  await expect(all.getByText('2 files will be deleted', { exact: false })).toBeVisible();
  await expect(all.getByLabel('Upload key')).toHaveCount(0);
  await all.getByRole('button', { name: 'Delete all' }).click();
  await expect(uploader.getByText('Deleted 2 files')).toBeVisible();
  await expect(uploader.getByText('No files yet.', { exact: false })).toBeVisible();
  await expect(uploader.getByText(/^0 files · /)).toBeVisible();

  await page.getByRole('button', { name: 'Refresh the file list' }).click();
  await expect(page.getByText('No files yet.', { exact: false })).toBeVisible();
});

test('a name with a lone surrogate saves under a well-formed name, and only then burns', async ({
  page,
}) => {
  // Before names were made well-formed, the worker threw building Content-Disposition, the
  // request fell through to the server's 404, and the page still claimed the file.
  const content = bytes(70_000, 11);
  const password = await uploadFromNode(
    [{ name: `lone${String.fromCharCode(0xd800)}.txt`, buffer: content }],
    { burn: true },
  );
  await openDrop(page, password);
  const shown = `lone${String.fromCodePoint(0xfffd)}.txt`;
  const saved = await download(page, shown);
  expect(saved.name.isWellFormed()).toBe(true);
  expect(saved.name).toMatch(/^lone.*\.txt$/);
  expect(sha256(saved.bytes)).toBe(sha256(content));
  await expect(
    page.getByText(`Downloaded “${isolated(shown)}”. It was deleted from the drop.`),
  ).toBeVisible();
  await dismissBurned(page, shown);
});

test('a row whose ID gets another file’s salt and meta shows what it would now save (review I2)', async ({
  page,
}) => {
  const original = Buffer.from('the file first listed');
  const replacement = Buffer.from('what the server serves in its place');
  const password = await uploadFromNode(
    [
      { name: 'original.txt', buffer: original },
      { name: 'replacement.txt', buffer: replacement },
    ],
    { burn: false },
  );
  // A server that turns: from the next list on, the first file's ID carries the second's salt,
  // meta and size, and its chunks are the second's. (The sizes tell the two apart.)
  let turned = false;
  const ids = new Map<number, string>();
  await page.route(/\/api\/v1\/(session|files)$/, async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as { files: FileInfo[] };
    for (const file of body.files) ids.set(file.size, file.id);
    const other = body.files.find((f) => f.size === replacement.length);
    if (!turned || !other) return route.fulfill({ response });
    const files = body.files.map((f) =>
      f.size === original.length ? { ...other, id: f.id, createdAt: f.createdAt } : f,
    );
    await route.fulfill({ response, json: { ...body, files } });
  });
  await page.route(/\/api\/v1\/files\/[^/]+\/chunks\/\d+$/, (route) => {
    const [from, to] = [ids.get(original.length), ids.get(replacement.length)];
    const url = route.request().url();
    return route.continue(
      turned && from && to ? { url: url.replace(`/files/${from}/`, `/files/${to}/`) } : {},
    );
  });

  await openDrop(page, password);
  const rows = fileList(page).locator('.file-row');
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0)).toContainText('replacement.txt'); // newest first
  await expect(rows.nth(1)).toContainText('original.txt');

  turned = true;
  await page.getByRole('button', { name: 'Refresh the file list' }).click();
  await expect(rows.nth(1)).toContainText('replacement.txt');
  await expect(fileList(page).getByText('original.txt')).toHaveCount(0);

  const saved = page.waitForEvent('download');
  await rows.nth(1).getByRole('button', { name: 'Download replacement.txt' }).click();
  const { name, bytes: contents } = await readDownload(await saved);
  expect(name).toBe('replacement.txt');
  expect(contents.equals(replacement)).toBe(true);
});

test('padding can’t hide a name’s real extension, and a long name keeps its own in view', async ({
  page,
  pageWatch,
}) => {
  // Hangul fillers draw as wide blanks: before review L7, "Invoice.pdf" and 40 of them, then
  // ".exe", showed as "Invoice.pdf …" and saved as an .exe.
  const filler = String.fromCodePoint(0x3164);
  const files = [
    { name: `Invoice.pdf${filler.repeat(40)}.exe`, shown: 'Invoice.pdf.exe' },
    { name: `Receipt.pdf${' '.repeat(40)}.exe`, shown: 'Receipt.pdf .exe' },
    { name: LONG_NAME, shown: LONG_NAME },
  ].map((file, i) => ({ ...file, buffer: bytes(1000 + i, 20 + i) }));
  const password = await uploadFromNode(files, { burn: false });
  await openDrop(page, password);

  for (const file of files) {
    const name = fileRow(page, file.shown).locator('.file-name');
    await expect(name).toHaveAttribute('title', file.shown);
    const extension = name.locator('.file-name-ext');
    await expect(extension).toHaveText(file.shown.slice(file.shown.lastIndexOf('.')));
    // In view: inside the name's box, which the row clips.
    const [box, ext] = await Promise.all([name.boundingBox(), extension.boundingBox()]);
    expect(ext && box && ext.x >= box.x && ext.x + ext.width <= box.x + box.width + 0.5).toBe(true);
  }
  // Only the part before the extension gives way.
  const base = fileRow(page, LONG_NAME).locator('.file-name-base');
  expect(await base.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);
  await pageWatch.screenshot(page, 'names');

  const saved = await download(page, 'Invoice.pdf.exe');
  expect(saved.name).toBe('Invoice.pdf.exe');
  expect(sha256(saved.bytes)).toBe(sha256(files[0]?.buffer ?? Buffer.alloc(0)));
});

test('a cancelled or tampered download saves nothing and never burns the file', async ({
  page,
  browserName,
  browser,
  pageWatch,
}) => {
  // A 5 MiB upload and three pages that open the drop: 21–30 s in WebKit, too close to 30.
  test.setTimeout(60_000);
  // Firefox's own words when the worker fails the download it was serving: expected here.
  pageWatch.allowConsole(/A ServiceWorker intercepted the request and encountered an unexpected/);
  const secret = {
    name: 'secret.bin',
    mimeType: 'application/octet-stream',
    buffer: bytes(5 * MiB, 5),
  };
  const { password } = await uploaderWith(browser, pageWatch, [secret], { burn: true });
  const mode = expectedMode(browserName);
  const started: Download[] = [];
  // Each attempt gets a page of its own: in Firefox under Playwright, a page whose streamed
  // download failed stops receiving mouse input (keyboard input still arrives).
  const recipient = async (target: Page): Promise<Page> => {
    pageWatch.watch(target);
    target.on('download', (d) => started.push(d));
    await openDrop(target, password);
    return target;
  };
  const start = async (target: Page): Promise<void> => {
    await fileRow(target, secret.name)
      .getByRole('button', { name: `Download ${secret.name}` })
      .click();
    if (mode === 'blob') {
      await target
        .getByRole('dialog', { name: 'Large download' })
        .getByRole('button', { name: 'Download anyway' })
        .click();
    }
  };

  // Cancelled mid-file: hold the second chunk, then press Cancel.
  const first = await recipient(page);
  const held: Route[] = [];
  await first.route('**/api/v1/files/*/chunks/1', (route) => {
    held.push(route);
  });
  await start(first);
  const row = fileRow(first, secret.name);
  await expect(row).toHaveAttribute('data-state', 'downloading');
  await expect.poll(() => held.length).toBe(1);
  await row.getByRole('button', { name: `Cancel download: ${secret.name}` }).click();
  await expect(row).toHaveAttribute('data-state', 'idle');
  await expect(row.getByText('Cancelled')).toBeVisible();
  for (const route of held) await route.abort().catch(() => undefined);

  // Tampered: one flipped bit in the first chunk's ciphertext.
  const second = await recipient(await page.context().newPage());
  await second.route('**/api/v1/files/*/chunks/0', async (route) => {
    const response = await route.fetch();
    const body = await response.body();
    body[40] = (body[40] ?? 0) ^ 1;
    await route.fulfill({ response, body });
  });
  await start(second);
  const tampered = fileRow(second, secret.name);
  await expect(tampered).toHaveAttribute('data-state', 'failed');
  await expect(tampered).toHaveAttribute('data-error', 'DECRYPT_FAILED');
  await expect(
    tampered.getByText('The file is damaged or was tampered with. Nothing was saved.'),
  ).toBeVisible();

  // A streamed download the browser had begun was failed, not completed; a Blob was never saved.
  // (Playwright never reports Firefox's failed downloads as finished: unfinished isn't saved either.)
  await expect.poll(() => started.length).toBe(mode === 'stream' ? 2 : 0);
  const outcome = (d: Download) =>
    Promise.race([d.failure(), second.waitForTimeout(2_000).then(() => 'unfinished')]);
  for (const d of started) expect(await outcome(d)).not.toBeNull();

  // Neither attempt burned the file: a clean download still works, and only that one burns it.
  const third = await recipient(await page.context().newPage());
  const saved = await download(third, secret.name, { expectWarning: mode === 'blob' });
  expect(sha256(saved.bytes)).toBe(sha256(secret.buffer));
  await dismissBurned(third, secret.name);
  expect(started).toHaveLength(mode === 'stream' ? 3 : 1);
});

/** The page's timers that show a streamed download in progress. */
interface DownloadTimers {
  /** Writes waiting for the browser to want more (their stall timeout, 120 s, is running). */
  readonly waiting: number;
  /** The keep-alive pings to the download worker (every 10 s). */
  readonly keepAlive: number;
}

/**
 * Runs in the page before its own scripts. Drops the download worker's requests for data, so
 * the page waits as if the browser had stopped reading (a paused download, a prompt left open),
 * and tracks the timers that show it.
 */
function stopReading(): void {
  const stall = new Set<number>();
  const keepAlive = new Set<number>();
  Object.assign(window, {
    e2eTimers: (): DownloadTimers => ({ waiting: stall.size, keepAlive: keepAlive.size }),
  });
  const onmessage = Object.getOwnPropertyDescriptor(MessagePort.prototype, 'onmessage');
  Object.defineProperty(MessagePort.prototype, 'onmessage', {
    configurable: true,
    enumerable: true,
    get: onmessage?.get,
    set(this: MessagePort, handler: ((event: MessageEvent) => void) | null) {
      const reads = (event: MessageEvent) => (event.data as { type?: unknown }).type !== 'pull';
      onmessage?.set?.call(
        this,
        handler && ((event: MessageEvent) => reads(event) && handler.call(this, event)),
      );
    },
  });
  // The page's own timers: the stall timeout (120 s) and the keep-alive (10 s) are the only ones
  // of their length.
  const { setTimeout, clearTimeout, setInterval, clearInterval } = window;
  Object.assign(window, {
    setTimeout(handler: TimerHandler, ms?: number, ...args: unknown[]): number {
      const id = setTimeout(handler, ms, ...args);
      if (ms === 120_000) stall.add(id);
      return id;
    },
    clearTimeout(id?: number): void {
      if (id !== undefined) stall.delete(id);
      clearTimeout(id);
    },
    setInterval(handler: TimerHandler, ms?: number, ...args: unknown[]): number {
      const id = setInterval(handler, ms, ...args);
      if (ms === 10_000) keepAlive.add(id);
      return id;
    },
    clearInterval(id?: number): void {
      if (id !== undefined) keepAlive.delete(id);
      clearInterval(id);
    },
  });
}

test('Cancel and Lock end a streamed download that the browser stopped reading', async ({
  page,
  browserName,
  pageWatch,
}) => {
  test.skip(expectedMode(browserName) === 'blob', 'a Blob download never waits for the browser');
  // Firefox's own words when the worker fails the download it was serving: expected here.
  pageWatch.allowConsole(/A ServiceWorker intercepted the request and encountered an unexpected/);
  const file = { name: 'paused.bin', buffer: bytes(100_000, 13) };
  const password = await uploadFromNode([file], { burn: true });
  const timers = (target: Page) =>
    target.evaluate(() => (window as unknown as { e2eTimers: () => DownloadTimers }).e2eTimers());
  /** A page whose download of `file` waits for a browser that doesn't read. */
  const stuck = async (target: Page) => {
    pageWatch.watch(target);
    await target.addInitScript(stopReading);
    await openDrop(target, password);
    const row = fileRow(target, file.name);
    await row.getByRole('button', { name: `Download ${file.name}` }).click();
    await expect(row).toHaveAttribute('data-state', 'downloading');
    await expect.poll(() => timers(target)).toEqual({ waiting: 1, keepAlive: 1 });
    return row;
  };

  // Cancel: the row is free again at once, and nothing waits or pings any more. (Each attempt
  // gets a page of its own: Firefox stops sending mouse input to a page whose download failed.)
  const row = await stuck(page);
  await row.getByRole('button', { name: `Cancel download: ${file.name}` }).click();
  await expect(row).toHaveAttribute('data-state', 'idle');
  await expect(row.getByText('Cancelled')).toBeVisible();
  await expect.poll(() => timers(page)).toEqual({ waiting: 0, keepAlive: 0 });

  // Lock: the same, behind the unlock view.
  const second = await page.context().newPage();
  await stuck(second);
  await second.getByRole('button', { name: 'Lock' }).click();
  await second.getByRole('button', { name: 'Lock and cancel transfers' }).click();
  await expect(second.getByRole('button', { name: 'Open drop' })).toBeVisible();
  await expect.poll(() => timers(second)).toEqual({ waiting: 0, keepAlive: 0 });

  // Neither burned the file.
  const third = await page.context().newPage();
  pageWatch.watch(third);
  await openDrop(third, password);
  await expect(fileRow(third, file.name)).toHaveCount(1);
});

test('a streamed download the browser ends says it may be blocking the site, and burns nothing', async ({
  page,
  browserName,
  pageWatch,
}) => {
  test.skip(expectedMode(browserName) === 'blob', 'a Blob reaches the browser whole, at the end');
  // Firefox's own words when a download the worker was serving ends early: expected here.
  pageWatch.allowConsole(/A ServiceWorker intercepted the request and encountered an unexpected/);
  // Three chunks, the middle one held: the browser is still taking the file when the download
  // ends there, so its end reaches the page before the last chunk does.
  const file = { name: 'ended.bin', buffer: bytes(9 * MiB, 14) };
  const password = await uploadFromNode([file], { burn: true });
  await openDrop(page, password);
  const held: Route[] = [];
  await page.route('**/api/v1/files/*/chunks/1', (route) => {
    held.push(route);
  });
  const row = fileRow(page, file.name);
  const started = page.waitForEvent('download');
  await row.getByRole('button', { name: `Download ${file.name}` }).click();
  const ended = await started;
  await expect.poll(() => held.length).toBe(1);
  // Cancelled in the browser. A download the browser refuses (Chrome and Edge with "Automatic
  // downloads" blocked) reaches the page the same way; Playwright's downloads skip that check.
  await ended.cancel();
  for (const route of held) await route.continue();
  await expect(row).toHaveAttribute('data-state', 'idle');
  await expect(
    row.getByText(
      'The browser stopped this download, so the file stays in the drop. If you didn’t cancel it, the browser may be blocking downloads from this site: allow “Automatic downloads” in its settings for this site.',
    ),
  ).toBeVisible();

  // Not burned: another page still lists it.
  const other = await page.context().newPage();
  pageWatch.watch(other);
  await openDrop(other, password);
  await expect(fileRow(other, file.name)).toHaveCount(1);
});

test.describe('with service workers blocked', () => {
  test.use({ serviceWorkers: 'block' });

  test('Chromium falls back to Blob downloads, and asks before a large one', async ({
    page,
    browser,
    browserName,
    pageWatch,
  }) => {
    test.skip(browserName !== 'chromium', 'WebKit always uses the fallback; one browser forces it');
    const small = { name: 'small file.txt', mimeType: 'text/plain', buffer: Buffer.from('small') };
    const large = {
      name: 'large.bin',
      mimeType: 'application/octet-stream',
      buffer: bytes(5 * MiB, 2),
    };
    const { password } = await uploaderWith(browser, pageWatch, [small, large], { burn: false });

    await openDrop(page, password);
    await expect(page.locator('#app')).toHaveAttribute('data-download', 'blob');
    const savedSmall = await download(page, small.name);
    expect(savedSmall.name).toBe(small.name);
    expect(sha256(savedSmall.bytes)).toBe(sha256(small.buffer));

    // Declining the warning fetches nothing.
    const chunkRequests: string[] = [];
    page.on('request', (req) => {
      if (req.url().includes('/chunks/')) chunkRequests.push(req.url());
    });
    await fileRow(page, large.name)
      .getByRole('button', { name: `Download ${large.name}` })
      .click();
    const warning = page.getByRole('dialog', { name: 'Large download' });
    await expect(warning.getByText('5 MB', { exact: false })).toBeVisible();
    await warning.getByRole('button', { name: 'Cancel' }).click();
    await expect(fileRow(page, large.name).getByText('Cancelled')).toBeVisible();
    expect(chunkRequests).toEqual([]);

    const savedLarge = await download(page, large.name, { expectWarning: true });
    expect(sha256(savedLarge.bytes)).toBe(sha256(large.buffer));
  });

  test('a burned Blob download stays on the page: Save again saves it again, Dismiss drops it', async ({
    page,
    browser,
    pageWatch,
  }) => {
    // The page can't know whether the browser saved a Blob (Safari's prompt, a dismissed share
    // sheet), yet the file is burned right after: so the page keeps it (review M1).
    const once = { name: 'once.txt', mimeType: 'text/plain', buffer: bytes(9_000, 5) };
    const { page: uploader, password } = await uploaderWith(browser, pageWatch, [once], {
      burn: true,
    });
    await openDrop(page, password);
    await expect(page.locator('#app')).toHaveAttribute('data-download', 'blob');
    const first = await download(page, once.name);
    expect(sha256(first.bytes)).toBe(sha256(once.buffer));

    const row = fileRow(page, once.name);
    await expect(row).toHaveAttribute('data-state', 'kept');
    await expect(row.getByText('Deleted from the drop.', { exact: false })).toBeVisible();
    await expect(row.getByRole('button', { name: `Download ${once.name}` })).toBeHidden();
    await expect(row.getByRole('button', { name: `Delete ${once.name}` })).toBeHidden();
    await expect(row.getByText('expires in', { exact: false })).toHaveCount(0);
    await pageWatch.screenshot(page, 'kept');
    await uploader.getByRole('button', { name: 'Refresh the file list' }).click();
    await expect(fileRow(uploader, once.name)).toHaveCount(0); // burned on the server

    // Saved again from the page's copy: the server isn't asked.
    const chunkRequests: string[] = [];
    page.on('request', (req) => {
      if (req.url().includes('/chunks/')) chunkRequests.push(req.url());
    });
    const again = page.waitForEvent('download');
    await row.getByRole('button', { name: `Save ${once.name} again` }).click();
    const second = await readDownload(await again);
    expect(second.name).toBe(first.name);
    expect(sha256(second.bytes)).toBe(sha256(once.buffer));
    expect(chunkRequests).toEqual([]);

    // A refresh keeps it; Dismiss lets it go.
    await page.getByRole('button', { name: 'Refresh the file list' }).click();
    await expect(row).toHaveAttribute('data-state', 'kept');
    await row.getByRole('button', { name: `Dismiss ${once.name}` }).click();
    await expect(row).toHaveCount(0);
    await expect(page.getByText('No files yet.', { exact: false })).toBeVisible();
  });

  test('a file larger than one fold comes out whole', async ({ page }) => {
    // BlobSink folds its chunks into a growing Blob every BLOB_FOLD_BYTES (review M10).
    const big = { name: 'big.bin', buffer: bytes(BLOB_FOLD_BYTES + 4 * MiB + 1, 11) };
    const password = await uploadFromNode([big], { burn: false });
    await openDrop(page, password);
    await expect(page.locator('#app')).toHaveAttribute('data-download', 'blob');
    const saved = await download(page, big.name, { expectWarning: true });
    expect(saved.bytes.length).toBe(big.buffer.length);
    expect(sha256(saved.bytes)).toBe(sha256(big.buffer));
  });

  test('a saved Blob is let go when a later file is saved, or after a minute', async ({
    page,
    browser,
    pageWatch,
  }) => {
    // A saved file stays in memory while its URL lives (review M10). The next save revokes the URLs
    // at least 10 s old; younger ones live on, since the browser may not have read them yet.
    const files = ['a', 'b', 'c'].map((n) => ({
      name: `${n}.txt`,
      mimeType: 'text/plain',
      buffer: Buffer.from(n.repeat(1000)),
    }));
    const { password } = await uploaderWith(browser, pageWatch, files, { burn: false });
    await page.addInitScript(() => {
      const urls = { created: [] as string[], revoked: [] as string[] };
      Object.assign(window, { blobUrls: urls });
      const create = URL.createObjectURL.bind(URL);
      const revoke = URL.revokeObjectURL.bind(URL);
      URL.createObjectURL = (blob: Blob) => {
        const url = create(blob);
        urls.created.push(url);
        return url;
      };
      URL.revokeObjectURL = (url: string) => {
        urls.revoked.push(url);
        revoke(url);
      };
    });
    const blobUrls = () =>
      page.evaluate(
        () =>
          (window as unknown as { blobUrls: { created: string[]; revoked: string[] } }).blobUrls,
      );
    const links = page.locator('a[download][hidden]');
    await page.clock.install();
    await openDrop(page, password);
    await expect(page.locator('#app')).toHaveAttribute('data-download', 'blob');
    await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 1_000);

    for (const file of files.slice(0, 2)) {
      const saved = await download(page, file.name);
      expect(sha256(saved.bytes)).toBe(sha256(file.buffer));
    }
    const [a, b] = (await blobUrls()).created;
    expect((await blobUrls()).revoked).toEqual([]);
    await expect(links).toHaveCount(2);

    await page.clock.fastForward(10_000);
    const c = await download(page, 'c.txt');
    expect(sha256(c.bytes)).toBe(sha256(files[2]?.buffer ?? Buffer.alloc(0)));
    const after = await blobUrls();
    expect(after.created).toHaveLength(3);
    expect(after.revoked).toEqual([a, b]);
    await expect(links).toHaveCount(1);

    await page.clock.fastForward(60_000);
    expect((await blobUrls()).revoked).toEqual([a, b, after.created[2]]);
    await expect(links).toHaveCount(0);
  });
});
