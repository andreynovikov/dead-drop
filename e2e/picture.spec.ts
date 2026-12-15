/**
 * Pictures as passwords and upload keys (M12), in each browser: a drop picture the page makes opens
 * its drop in another browser, also after the browser itself recompresses or shrinks it; the golden
 * fixtures (JPEG, HEIC by way of JPEG, WebP) read everywhere; cropped pictures, photos and other
 * files open nothing and send nothing; and a key picture from `keys add --picture` fills the key
 * field, and the delete dialogs' key field too. Node's own reading of the same PNGs is in
 * test/unit/shared/picture*.test.ts.
 */
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import type { Locator, Page } from '@playwright/test';
import { readPicture } from '../shared/picture.ts';
import { readPng } from '../test/helpers/pictures.ts';
import { uploadKey, uploadKeyPicture } from './env.ts';
import { expect, test } from './fixtures.ts';
import {
  bytes,
  choosePicture,
  download,
  enterKey,
  fileRow,
  isolated,
  keyInput,
  openNewDrop,
  openPictureDrop,
  passwordInput,
  type UploadPayload,
  upload,
} from './helpers.ts';

const FIXTURES = resolve(import.meta.dirname, '../test/fixtures/pictures');
const GOLDEN = {
  code: 'WCKA-KP9D-0ZSF-F85F-CA5R',
  key: 'ddk_c_geUbpgRAEw7r_9HsVmYw21PQpnVyIoGCo_NXDZ1lo',
};
const FIXTURE_FILES = ['.png', '-q50.jpg', '-heic.jpg', '-q50.webp'];
const TYPES: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp' };

const MESSAGES = {
  noDrop: 'This picture doesn’t open a drop.',
  isKey: 'This picture is an upload key: key pictures are tall and grey.',
  noKey: 'This picture isn’t an upload key.',
  isDrop: 'That picture opens a drop: drop pictures are square and coloured.',
  notImage: 'That file isn’t a picture.',
  tooLarge: 'That picture is too large',
  unreadable: 'This browser can’t open that picture.',
};

async function fixture(name: string): Promise<UploadPayload> {
  const type = TYPES[name.slice(name.lastIndexOf('.') + 1)] ?? 'application/octet-stream';
  return { name, mimeType: type, buffer: await readFile(resolve(FIXTURES, name)) };
}

interface Copy {
  /** A part of the source to keep, [x, y, width, height]; all of it by default. */
  readonly crop?: readonly [number, number, number, number];
  /** The copy's width; its height keeps the kept part's shape. */
  readonly width?: number;
  readonly type: 'image/png' | 'image/jpeg' | 'image/webp';
  readonly quality?: number;
}

/** A copy of a picture made by the browser's own canvas, as an app that edits or sends it would. */
async function browserCopy(page: Page, source: Buffer, copy: Copy): Promise<UploadPayload> {
  const out = await page.evaluate(
    async ({ base64, crop, width, type, quality }) => {
      const data = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
      const bitmap = await createImageBitmap(new Blob([data]));
      const [sx, sy, sw, sh] = crop ?? [0, 0, bitmap.width, bitmap.height];
      const canvas = document.createElement('canvas');
      canvas.width = width ?? sw;
      canvas.height = Math.round((sh * canvas.width) / sw);
      const context = canvas.getContext('2d');
      if (!context) throw new Error('no 2d context');
      context.imageSmoothingQuality = 'high';
      context.drawImage(bitmap, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height);
      const blob = await new Promise<Blob | null>((done) => canvas.toBlob(done, type, quality));
      if (!blob) throw new Error('toBlob failed');
      let text = '';
      for (const byte of new Uint8Array(await blob.arrayBuffer()))
        text += String.fromCharCode(byte);
      return { type: blob.type, base64: btoa(text) };
    },
    { base64: source.toString('base64'), ...copy },
  );
  const extension = out.type.slice('image/'.length);
  return {
    name: `copy.${extension}`,
    mimeType: out.type,
    buffer: Buffer.from(out.base64, 'base64'),
  };
}

/** A photo-like JPEG the browser draws: soft blobs of colour on a gradient, with grain. */
async function browserPhoto(page: Page, width: number, height: number): Promise<UploadPayload> {
  const base64 = await page.evaluate(
    async ({ width, height }) => {
      let x = 2026;
      const random = () => {
        x ^= x << 13;
        x ^= x >>> 17;
        x ^= x << 5;
        return (x >>> 0) / 2 ** 32;
      };
      const colour = () =>
        `rgb(${(random() * 255) | 0} ${(random() * 255) | 0} ${(random() * 255) | 0})`;
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const context = canvas.getContext('2d');
      if (!context) throw new Error('no 2d context');
      const sky = context.createLinearGradient(0, 0, 0, height);
      sky.addColorStop(0, colour());
      sky.addColorStop(1, colour());
      context.fillStyle = sky;
      context.fillRect(0, 0, width, height);
      for (let i = 0; i < 6; i++) {
        const [cx, cy, r] = [random() * width, random() * height, (0.1 + random() * 0.4) * width];
        const blob = context.createRadialGradient(cx, cy, 0, cx, cy, r);
        blob.addColorStop(0, colour());
        blob.addColorStop(1, 'transparent');
        context.fillStyle = blob;
        context.fillRect(0, 0, width, height);
      }
      const pixels = context.getImageData(0, 0, width, height);
      for (let i = 0; i < pixels.data.length; i++) {
        if (i % 4 !== 3) pixels.data[i] = (pixels.data[i] ?? 0) + (random() - 0.5) * 24;
      }
      context.putImageData(pixels, 0, 0);
      const jpeg = await new Promise<Blob | null>((done) => canvas.toBlob(done, 'image/jpeg', 0.9));
      if (!jpeg) throw new Error('toBlob failed');
      let text = '';
      for (const byte of new Uint8Array(await jpeg.arrayBuffer()))
        text += String.fromCharCode(byte);
      return btoa(text);
    },
    { width, height },
  );
  return { name: 'photo.jpg', mimeType: 'image/jpeg', buffer: Buffer.from(base64, 'base64') };
}

/** The API paths the page asks for, as it asks for them. */
function apiCalls(page: Page): string[] {
  const calls: string[] = [];
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname;
    const at = path.indexOf('/api/v1/');
    if (at >= 0) calls.push(path.slice(at + '/api/v1'.length));
  });
  return calls;
}

/**
 * The unlock view's button, or the key field's: a page shows one of them at a time. In a delete
 * dialog, the dialog's.
 */
const usePicture = (within: Page | Locator) =>
  within.getByRole('button', { name: 'Use a picture' });

/**
 * Drags `file` over `area` and drops it there, as a file from the desktop. The page dispatches
 * the events itself: Playwright's `dispatchEvent` with a DataTransfer crashes Firefox's page when
 * the target is in a modal dialog (Playwright 1.65).
 */
async function dropOn(page: Page, area: Locator, file: UploadPayload): Promise<void> {
  const dataTransfer = await page.evaluateHandle(
    ({ base64, name, type }) => {
      const transfer = new DataTransfer();
      const data = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
      transfer.items.add(new File([data], name, { type }));
      return transfer;
    },
    { base64: file.buffer.toString('base64'), name: file.name, type: file.mimeType },
  );
  const send = (type: string) =>
    area.evaluate(
      (el, { type, transfer }) => {
        el.dispatchEvent(
          new DragEvent(type, { dataTransfer: transfer, bubbles: true, cancelable: true }),
        );
      },
      { type, transfer: dataTransfer },
    );
  await send('dragenter');
  await expect(area).toHaveClass(/\bis-dragging\b/);
  await send('dragover');
  await send('drop');
  await expect(area).not.toHaveClass(/\bis-dragging\b/);
}

test('a page-made drop picture opens its drop in another browser, also as the browser’s own JPEG, WebP and 320 px copies', async ({
  page,
  browser,
  browserName,
  pageWatch,
}) => {
  const { password, picture } = await openPictureDrop(page);
  expect(picture.name).toMatch(/^IMG_\d{8}_\d{6}\.png$/);
  // The PNG the browser saved holds the code the page shows, as Node reads it.
  expect(readPicture(readPng(picture.bytes))).toEqual({ kind: 'drop', code: password });
  const note = page.locator('[data-section="picture"]');
  await expect(note.getByText('Drop picture saved')).toBeVisible();
  await expect(note.getByText(picture.name, { exact: false })).toBeVisible();
  await pageWatch.screenshot(page, 'picture-saved');

  await enterKey(page, uploadKey());
  const file = {
    name: 'report.bin',
    mimeType: 'application/octet-stream',
    buffer: bytes(300_000, 12),
  };
  await upload(page, [file], { burn: false });

  const context = await browser.newContext();
  const other = await context.newPage();
  pageWatch.watch(other);
  await other.goto('./');
  const png = { name: picture.name, mimeType: 'image/png', buffer: picture.bytes };
  const copies: Record<string, UploadPayload> = {
    PNG: png,
    'JPEG q50': await browserCopy(other, picture.bytes, { type: 'image/jpeg', quality: 0.5 }),
    '320 px JPEG q50': await browserCopy(other, picture.bytes, {
      type: 'image/jpeg',
      quality: 0.5,
      width: 320,
    }),
  };
  const webp = await browserCopy(other, picture.bytes, { type: 'image/webp', quality: 0.5 });
  if (webp.mimeType === 'image/webp') copies['WebP q50'] = webp;
  else {
    // WebKit's canvas encodes no WebP; it reads the WebP fixtures below.
    expect(browserName).toBe('webkit');
  }
  for (const [what, copy] of Object.entries(copies)) {
    await other.goto('./');
    await choosePicture(other, usePicture(other), copy);
    await expect(other.getByRole('heading', { name: 'Your drop' }), what).toBeVisible({
      timeout: 30_000,
    });
    await expect(fileRow(other, file.name), what).toBeVisible();
  }
  const saved = await download(other, file.name);
  expect(saved.bytes.equals(file.buffer)).toBe(true);
  await pageWatch.closeContext(context);
});

test('the golden drop pictures read in this browser: PNG, JPEG, HEIC by way of JPEG, WebP', async ({
  page,
}) => {
  // Held, so the page stays on the code it read.
  await page.route('**/api/v1/pow', () => undefined);
  for (const suffix of FIXTURE_FILES) {
    await page.goto('./');
    await choosePicture(page, usePicture(page), await fixture(`drop${suffix}`));
    await expect(passwordInput(page), suffix).toHaveValue(GOLDEN.code);
  }
});

test('the golden key pictures read in this browser, in the key field', async ({
  page,
  pageWatch,
}) => {
  pageWatch.allowStatus(403); // no server knows the golden key
  await openNewDrop(page);
  for (const suffix of FIXTURE_FILES) {
    await keyInput(page).fill('');
    await choosePicture(page, usePicture(page), await fixture(`key${suffix}`));
    await expect(keyInput(page), suffix).toHaveValue(GOLDEN.key);
    await expect(page.getByText('This upload key isn’t valid.')).toBeVisible();
  }
});

test('cropped pictures, photos and other files open nothing, and send nothing', async ({
  page,
}) => {
  const calls = apiCalls(page);
  await page.goto('./');
  const drop = await fixture('drop.png');
  const cases: [string, UploadPayload, string][] = [
    [
      'a tile cut off one side',
      await browserCopy(page, drop.buffer, { crop: [64, 0, 960, 1024], type: 'image/png' }),
      MESSAGES.noDrop,
    ],
    [
      'cropped to keep its shape',
      await browserCopy(page, drop.buffer, { crop: [64, 64, 960, 960], type: 'image/png' }),
      MESSAGES.noDrop,
    ],
    ['a square photo', await browserPhoto(page, 1024, 1024), MESSAGES.noDrop],
    ['a photo of a key picture’s shape', await browserPhoto(page, 1024, 1280), MESSAGES.noDrop],
    ['an ordinary photo', await browserPhoto(page, 1600, 1200), MESSAGES.noDrop],
    ['a key picture', await fixture('key.png'), MESSAGES.isKey],
    [
      'a text file',
      { name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('WCKA-KP9D') },
      MESSAGES.notImage,
    ],
    [
      'a broken image',
      { name: 'broken.png', mimeType: 'image/png', buffer: bytes(2000, 3) },
      MESSAGES.unreadable,
    ],
    [
      'an image over 32 MiB',
      { name: 'huge.jpg', mimeType: 'image/jpeg', buffer: Buffer.alloc(32 * 2 ** 20 + 1) },
      MESSAGES.tooLarge,
    ],
  ];
  for (const [what, file, message] of cases) {
    await page.goto('./');
    await choosePicture(page, usePicture(page), file);
    await expect(page.getByText(message, { exact: false }), what).toBeVisible();
    await expect(passwordInput(page), what).toHaveValue('');
  }
  expect(calls.filter((call) => call === '/pow' || call === '/session')).toEqual([]);
});

test('a key picture from `keys add --picture` fills the key field, and uploads', async ({
  page,
}) => {
  const { path, key } = uploadKeyPicture();
  await openNewDrop(page);
  await choosePicture(page, usePicture(page), {
    name: 'key.png',
    mimeType: 'image/png',
    buffer: await readFile(path),
  });
  await expect(keyInput(page)).toHaveValue(key);
  await expect(page.getByText(/^Key accepted/)).toBeVisible();
  const file = { name: 'with-picture-key.txt', mimeType: 'text/plain', buffer: bytes(5000, 4) };
  await upload(page, [file], { burn: false });
});

test('the key field turns down a drop picture or a photo, and sends nothing', async ({ page }) => {
  const calls = apiCalls(page);
  await openNewDrop(page);
  for (const [file, message] of [
    [await fixture('drop.png'), MESSAGES.isDrop],
    [await browserPhoto(page, 1024, 1280), MESSAGES.noKey],
  ] as const) {
    await choosePicture(page, usePicture(page), file);
    await expect(page.getByText(message, { exact: false })).toBeVisible();
    await expect(keyInput(page)).toHaveValue('');
  }
  expect(calls).not.toContain('/keys/check');
});

test('a picture dropped on the unlock view or the key field is read as one chosen', async ({
  page,
}) => {
  const { path, key } = uploadKeyPicture();
  await page.goto('./');
  await dropOn(page, page.locator('[data-view="unlock"]'), await fixture('drop-q50.jpg'));
  await expect(page.getByRole('heading', { name: 'Your drop' })).toBeVisible({ timeout: 30_000 });
  await dropOn(page, page.locator('.field').filter({ has: keyInput(page) }), {
    name: 'key.png',
    mimeType: 'image/png',
    buffer: await readFile(path),
  });
  await expect(keyInput(page)).toHaveValue(key);
  await expect(page.getByText(/^Key accepted/)).toBeVisible();
});

test('the delete dialogs take a key picture, chosen or dropped, as the key field does', async ({
  page,
}) => {
  const { path, key } = uploadKeyPicture();
  const keyPicture = { name: 'key.png', mimeType: 'image/png', buffer: await readFile(path) };
  await openNewDrop(page);
  await enterKey(page, key);
  const files = ['first.txt', 'second.txt'].map((name, i) => ({
    name,
    mimeType: 'text/plain',
    buffer: bytes(3000, 20 + i),
  }));
  await upload(page, files, { burn: false });
  // With the upload area's key forgotten, deleting asks for a key.
  await page.getByRole('button', { name: 'Forget key' }).click();
  await expect(keyInput(page)).toHaveValue('');
  const sentKeys: string[] = [];
  page.on('request', (request) => {
    const sent = request.headers()['x-upload-key'];
    if (sent !== undefined) sentKeys.push(sent);
  });

  // One file: a drop picture is turned down on the page, and a key picture fills the field.
  await fileRow(page, 'first.txt').getByRole('button', { name: 'Delete first.txt' }).click();
  const one = page.getByRole('dialog', { name: `Delete “${isolated('first.txt')}”?` });
  const dialogKey = (dialog: Locator) => dialog.getByLabel('Upload key', { exact: true });
  await choosePicture(page, usePicture(one), await fixture('drop.png'));
  await expect(one.getByText(MESSAGES.isDrop)).toBeVisible();
  await expect(dialogKey(one)).toHaveValue('');
  await choosePicture(page, usePicture(one), keyPicture);
  await expect(dialogKey(one)).toHaveValue(key);
  await expect(one.getByText(MESSAGES.isDrop)).toHaveCount(0);
  expect(sentKeys).toEqual([]);
  await one.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(page.getByText(`Deleted “${isolated('first.txt')}”`)).toBeVisible();
  await expect(fileRow(page, 'first.txt')).toHaveCount(0);

  // All files: a key picture dropped on the dialog's key field.
  await page.getByRole('button', { name: 'Delete all' }).click();
  const all = page.getByRole('dialog', { name: 'Delete every file?' });
  await dropOn(page, all.locator('.field'), keyPicture);
  await expect(dialogKey(all)).toHaveValue(key);
  await all.getByRole('button', { name: 'Delete all' }).click();
  await expect(page.getByText('Deleted 1 file')).toBeVisible();
  await expect(page.getByText('No files yet.', { exact: false })).toBeVisible();
  expect(sentKeys).toEqual([key, key]);
  // The dialogs' key stays theirs: the upload area's field is still empty.
  await expect(keyInput(page)).toHaveValue('');
});
