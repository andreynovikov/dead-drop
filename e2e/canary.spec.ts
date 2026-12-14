/**
 * Plaintext canary through the UI: the scan of test/integration/canary.test.ts, with the files
 * going through a real browser this time (its file picker, its WebCrypto, the pages as built).
 * Names, types and contents carry unique markers; none of them, nor the password, the upload key,
 * the drop secret or any key derived from them, may appear in this drop's folder, in the server's
 * own files or in the server's log. Keys are derived here independently, with node:crypto. The drop
 * is made with the Picture button and the key read from a key picture (M12), so the code and the
 * key that came out of pictures are covered too, and so is the picture's name.
 */
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import {
  CHUNK_SIZE,
  type CompleteUploadResponse,
  type FileInfo,
  type PublicConfig,
} from '../shared/contract.ts';
import { base64urlDecode } from '../shared/encoding.ts';
import {
  byteForms,
  filesUnder,
  nodeDropSecrets,
  openMeta,
  readServerSecret,
  textForms,
} from '../test/helpers/canary.ts';
import { dataDirPath, serverLogPath, uploadKeyPicture } from './env.ts';
import { expect, test } from './fixtures.ts';
import { choosePicture, download, keyInput, openPictureDrop, upload } from './helpers.ts';

test('no marker, password or key reaches the server’s disk or log', async ({ page }) => {
  const tag = randomBytes(9).toString('base64url');
  const markers = {
    nameAscii: `CANARY-NAME-${tag}-ascii.txt`,
    nameUnicode: `Канарейка-${tag}-名前-🐤.bin`,
    nameRtl: `קנרית-${tag}-ملف.dat`,
    type: `application/x-canary-${tag}`,
    contentAscii: `CANARY-CONTENT-${tag}-ascii`,
    contentUnicode: `СОДЕРЖИМОЕ-${tag}-内容-🐤`,
  };
  const content = Buffer.from(`${markers.contentAscii} ${markers.contentUnicode}\n`);
  // Three chunks, with markers at the start, across the first boundary and at the end.
  const big = randomBytes(2 * CHUNK_SIZE + 1000);
  for (const at of [0, CHUNK_SIZE - 20, big.length - content.length]) content.copy(big, at);

  const published: FileInfo[] = [];
  page.on('response', async (response) => {
    if (
      response.request().method() === 'POST' &&
      /\/uploads\/[^/]+\/complete$/.test(response.url())
    ) {
      published.push(((await response.json()) as CompleteUploadResponse).file);
    }
  });
  const { password, picture } = await openPictureDrop(page);
  const { path: keyPicture, key } = uploadKeyPicture();
  await choosePicture(page, page.getByRole('button', { name: 'Use a picture' }), {
    name: 'key.png',
    mimeType: 'image/png',
    buffer: await readFile(keyPicture),
  });
  await expect(keyInput(page)).toHaveValue(key);
  await expect(page.getByText(/^Key accepted/)).toBeVisible();
  await upload(
    page,
    [
      {
        name: markers.nameAscii,
        mimeType: markers.type,
        buffer: Buffer.from(`${content}`.repeat(5)),
      },
      { name: markers.nameUnicode, mimeType: markers.type, buffer: big },
    ],
    { burn: false },
  );
  await upload(page, [{ name: markers.nameRtl, mimeType: 'text/plain', buffer: content }], {
    burn: true,
  });
  await expect.poll(() => published.length).toBe(3);

  // Positive control: the markers really are in what comes back out (and the burn file is
  // claimed, so its record is rewritten too).
  const saved = await download(page, markers.nameRtl);
  expect(saved.bytes.includes(Buffer.from(markers.contentUnicode))).toBe(true);

  // Every secret, derived independently of web/src/core.
  const config = (await (await page.request.get('/api/v1/config')).json()) as PublicConfig;
  const dataDir = dataDirPath('main');
  const secrets = nodeDropSecrets(password, config.kdf, await readServerSecret(dataDir));
  // They are the keys in use: the drop's own meta key opens what the page sent.
  const names = published.map((file) => {
    const json = openMeta(secrets.metaKey, file.fileSalt, file.meta);
    return JSON.parse(json ?? '{}').name;
  });
  expect(names.sort()).toEqual([markers.nameAscii, markers.nameUnicode, markers.nameRtl].sort());
  const keys = [
    secrets.master,
    secrets.lookupId,
    secrets.dropSecret,
    secrets.dropMaster,
    secrets.metaKey,
    ...published.map((file) => secrets.fileKey(base64urlDecode(file.fileSalt))),
  ];
  const forbidden = [
    ...Object.entries(markers).map(([label, text]) => ({ label, forms: textForms(text) })),
    { label: 'password', forms: textForms(password) },
    { label: 'picture name', forms: textForms(picture.name) },
    { label: 'upload key', forms: textForms(key) },
    ...keys.map((k, i) => ({ label: `derived key ${i}`, forms: byteForms(k) })),
  ];

  // This drop's folder (found by its files' ids), the server's own files and its log. Other
  // tests share the server, so only their drops are left out.
  const all = await filesUnder(dataDir);
  const ids = new Set(published.map((file) => `${file.id}.json`));
  const dropDirs = new Set(
    all.filter((path) => ids.has(path.slice(path.lastIndexOf('/') + 1))).map((p) => join(p, '..')),
  );
  expect(dropDirs.size).toBe(1);
  const paths = [
    ...all.filter((path) => [...dropDirs].some((dir) => path.startsWith(`${dir}/`))),
    ...['instance.json', 'keys.json', 'key-usage.json'].map((name) => join(dataDir, name)),
    serverLogPath('main'),
  ];
  let scanned = 0;
  for (const path of paths) {
    const bytes = await readFile(path).catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return null; // key-usage.json appears after the first flush
      throw err;
    });
    if (!bytes) continue;
    scanned += bytes.length;
    for (const { label, forms } of forbidden) {
      const leak = forms.find((form) => bytes.includes(form));
      expect(leak, `${label} found in ${relative(dataDir, path)}`).toBeUndefined();
    }
  }
  expect(scanned).toBeGreaterThan(big.length);
});
