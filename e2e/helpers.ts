/** Steps the specs share: opening drops, entering the key, uploading, downloading. */
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { Browser, Locator, Page } from '@playwright/test';
import { ApiClient } from '../web/src/core/api.ts';
import { checkPassword, generateCode } from '../web/src/core/password.ts';
import { DropSession } from '../web/src/core/session.ts';
import { uploadFile } from '../web/src/core/upload.ts';
import { MAIN_URL, uploadKey } from './env.ts';
import { expect, type PageWatch } from './fixtures.ts';

export interface UploadPayload {
  readonly name: string;
  readonly mimeType: string;
  readonly buffer: Buffer;
}

/** Deterministic pseudo-random bytes (so a failure can be reproduced). */
export function bytes(size: number, seed = 1): Buffer {
  const out = Buffer.alloc(size);
  let x = seed >>> 0 || 1;
  for (let i = 0; i < size; i++) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    out[i] = x & 0xff;
  }
  return out;
}

/**
 * A name as the page draws it inside a sentence (`Deleted “…”`, the delete dialog's title): between
 * a first strong isolate and a pop directional isolate, so its direction can't reorder the words
 * around it (M11). Labels (`aria-label`) carry names as they are.
 */
export function isolated(name: string): string {
  return `${String.fromCodePoint(0x2068)}${name}${String.fromCodePoint(0x2069)}`;
}

export function passwordInput(page: Page): Locator {
  return page.getByLabel('Password', { exact: true });
}

/**
 * Generates a code on the unlock view, opens the drop and returns the code. Pages open `./`, the
 * test's baseURL, which may include a base path (e2e/base-path.spec.ts).
 */
export async function openNewDrop(page: Page): Promise<string> {
  await page.goto('./');
  await page.getByRole('button', { name: 'Generate' }).click();
  const password = await passwordInput(page).inputValue();
  expect(password).toMatch(/^[0-9A-Z]{4}(-[0-9A-Z]{4}){4}$/);
  await page.getByRole('button', { name: 'Open drop' }).click();
  await expect(page.getByRole('heading', { name: 'Your drop' })).toBeVisible({ timeout: 30_000 });
  return password;
}

/**
 * Makes a drop with the unlock view's Picture button (M12), which saves the drop's picture and
 * opens the drop. Returns the code the page shows beside it and the picture the browser saved.
 */
export async function openPictureDrop(
  page: Page,
): Promise<{ readonly password: string; readonly picture: Saved }> {
  await page.goto('./');
  const saved = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Picture', exact: true }).click();
  const picture = await readDownload(await saved);
  await expect(page.getByRole('heading', { name: 'Your drop' })).toBeVisible({ timeout: 30_000 });
  const password = (await page.locator('.picture-code').textContent()) ?? '';
  expect(password).toMatch(/^[0-9A-Z]{4}(-[0-9A-Z]{4}){4}$/);
  return { password, picture };
}

const interceptingChoosers = new WeakSet<Page>();

/** Clicks a "Use a picture" button and chooses `file` in the file chooser it opens. */
export async function choosePicture(
  page: Page,
  button: Locator,
  file: UploadPayload,
): Promise<void> {
  // Playwright intercepts file choosers only while a `filechooser` listener exists, and turns that
  // on and off without waiting for the browser. A `waitForEvent` per call toggles it, and a click
  // that overtakes the toggle opens a chooser nobody sees (about 1 in 40 in Firefox). So a listener
  // stays for the page's life, and a round trip lets the first switch-on land before any click.
  if (!interceptingChoosers.has(page)) {
    interceptingChoosers.add(page);
    page.on('filechooser', () => undefined);
    await page.evaluate(() => undefined);
  }
  const chooser = page.waitForEvent('filechooser');
  await button.click();
  await (await chooser).setFiles(file);
}

/** Opens an existing drop by typing its password. */
export async function openDrop(page: Page, password: string): Promise<void> {
  await page.goto('./');
  await passwordInput(page).fill(password);
  await page.getByRole('button', { name: 'Open drop' }).click();
  await expect(page.getByRole('heading', { name: 'Your drop' })).toBeVisible({ timeout: 30_000 });
}

export function keyInput(page: Page): Locator {
  return page.getByLabel('Upload key', { exact: true });
}

/** Types the upload key and waits for the server to accept it. */
export async function enterKey(page: Page, key: string): Promise<void> {
  await keyInput(page).fill(key);
  await keyInput(page).blur();
  await expect(page.getByText(/^Key accepted/)).toBeVisible();
}

/** Chooses files in the upload area's drop zone (the key field has a picture input of its own). */
export async function chooseFiles(page: Page, files: readonly UploadPayload[]): Promise<void> {
  await page.locator('.dropzone input[type="file"]').setInputFiles([...files]);
}

export function fileList(page: Page): Locator {
  return page.locator('[data-section="files"] .file-list');
}

export function uploadItems(page: Page): Locator {
  return page.locator('.upload-item');
}

export function sha256(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

/** A file's row in the list, found by its decrypted name. */
export function fileRow(page: Page, name: string): Locator {
  return fileList(page)
    .locator('.file-row')
    .filter({ has: page.locator('.file-name').getByText(name, { exact: true }) });
}

/**
 * After a burn file's download: its row leaves the list, or on the Blob path stays with "Save
 * again" until dismissed (review M1); this dismisses it and waits until the row is gone.
 */
export async function dismissBurned(page: Page, name: string): Promise<void> {
  const row = fileRow(page, name);
  if ((await page.locator('#app').getAttribute('data-download')) === 'blob') {
    await expect(row.getByRole('button', { name: `Save ${name} again` })).toBeVisible();
    await row.getByRole('button', { name: `Dismiss ${name}` }).click();
  }
  await expect(row).toHaveCount(0);
}

/** Uploads `files` as one batch (burn on or off) and waits until every one is in the list. */
export async function upload(
  page: Page,
  files: readonly UploadPayload[],
  options: { readonly burn: boolean },
): Promise<void> {
  const burn = page.getByLabel('Delete after the first download');
  if (options.burn) await burn.check();
  else await burn.uncheck();
  await chooseFiles(page, files);
  for (const item of await uploadItems(page).all()) {
    await expect(item).toHaveAttribute('data-state', 'done', { timeout: 60_000 });
  }
  for (const file of files) await expect(fileRow(page, file.name)).toBeVisible();
}

/**
 * A second browser (its own context, so its own storage) that creates a drop and uploads `files`
 * into it with the e2e key. Returns its page and the drop's password.
 */
export async function uploaderWith(
  browser: Browser,
  pageWatch: PageWatch,
  files: readonly UploadPayload[],
  options: { readonly burn: boolean },
): Promise<{ readonly page: Page; readonly password: string }> {
  const context = await browser.newContext();
  const page = await context.newPage();
  pageWatch.watch(page);
  const password = await openNewDrop(page);
  await enterKey(page, uploadKey());
  await upload(page, files, options);
  return { page, password };
}

/**
 * Creates a drop and uploads `files` into it from Node, with the browser's own core code but no
 * browser: as a modified client could, so a name may hold anything JSON can carry (a lone
 * surrogate, say), which no browser `File` can. Returns the drop's password.
 */
export async function uploadFromNode(
  files: readonly { readonly name: string; readonly buffer: Buffer }[],
  options: { readonly burn: boolean },
): Promise<string> {
  const password = generateCode();
  const check = checkPassword(password);
  if (!check.ok) throw new Error('generated code rejected');
  const api = new ApiClient({ baseUrl: MAIN_URL });
  const session = await DropSession.open(api, await api.config(), check.password);
  for (const file of files) {
    // Not a File: Node would make its name well-formed.
    const source = Object.assign(new Blob([new Uint8Array(file.buffer)]), {
      name: file.name,
      lastModified: 0,
    });
    await uploadFile(session, source, { key: uploadKey(), ttlSeconds: 3600, burn: options.burn });
  }
  return password;
}

export interface Saved {
  readonly name: string;
  readonly bytes: Buffer;
}

/** Clicks a file's Download button and returns what the browser saved. */
export async function download(
  page: Page,
  name: string,
  options: { readonly expectWarning?: boolean } = {},
): Promise<Saved> {
  const saved = page.waitForEvent('download', { timeout: 60_000 });
  await fileRow(page, name)
    .getByRole('button', { name: `Download ${name}` })
    .click();
  if (options.expectWarning) {
    await page
      .getByRole('dialog', { name: 'Large download' })
      .getByRole('button', {
        name: 'Download anyway',
      })
      .click();
  }
  return readDownload(await saved);
}

export async function readDownload(download: import('@playwright/test').Download): Promise<Saved> {
  const path = await download.path();
  return { name: download.suggestedFilename(), bytes: await readFile(path) };
}

/** How a browser saves a download here: WebKit by a Blob, the others streamed (M7). */
export const expectedMode = (browserName: string): 'blob' | 'stream' =>
  browserName === 'webkit' ? 'blob' : 'stream';

/** The page's timers that show a streamed download in progress. */
export interface DownloadTimers {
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
export function stopReading(): void {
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
