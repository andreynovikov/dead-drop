/**
 * The page's lists (M15, scripts/page-lists.ts) from a folder laid out as web/dist: every file in
 * exactly one place, the cover's names for the app's own files, and nothing the lists don't name.
 * From a real build, and the image's: build-web.test.ts.
 */
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { parseList, sha256 } from '../../../scripts/check-page.ts';
import { pageLists, writePageLists } from '../../../scripts/page-lists.ts';

const FILES: Record<string, string> = {
  'index.html': '<!doctype html>\n',
  'styles.css': 'body {}\n',
  'app.js': 'app()\n',
  'favicon.svg': '<svg/>\n',
  'sw.js': 'sw()\n',
  'pow-worker.js': 'pow()\n',
  'favicon-open.svg': '<svg><circle/></svg>\n',
  'favicon-transfer.svg': '<svg><circle/><circle/></svg>\n',
  'cover/index.html': '<meta name="settings" content="" />\n',
  'cover/compress.css': 'main {}\n',
  'cover/compress.js': 'compress()\n',
  'cover/icon.svg': '<svg><g/></svg>\n',
  'cover/worker.js': 'pow()\n',
};

let dir = '';
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'dead-drop-lists-'));
  await mkdir(join(dir, 'cover'));
  for (const [name, text] of Object.entries(FILES)) await writeFile(join(dir, name), text);
});
afterEach(() => rm(dir, { recursive: true, force: true }));

const hashOf = (name: string) => sha256(Buffer.from(FILES[name] ?? ''));

describe('pageLists', () => {
  test('both lists, each file under the name it is served by', async () => {
    const lists = await pageLists(dir);
    const page = parseList(lists.page);
    const cover = parseList(lists.cover);
    assert.equal(page.mode, 'page');
    assert.equal(cover.mode, 'cover');
    for (const name of [
      'index.html',
      'styles.css',
      'app.js',
      'favicon.svg',
      'sw.js',
      'favicon-open.svg',
      'favicon-transfer.svg',
    ]) {
      assert.equal(page.hashes.get(name), hashOf(name), name);
    }
    assert.equal(cover.hashes.get('index.html'), hashOf('cover/index.html'));
    assert.equal(cover.hashes.get('worker.js'), hashOf('cover/worker.js'));
    assert.equal(cover.hashes.get('assets/codec.js'), hashOf('app.js'));
    assert.equal(cover.hashes.get('assets/editor.css'), hashOf('styles.css'));
    assert.equal(cover.hashes.get('save.js'), hashOf('sw.js'));
    const out = await mkdtemp(join(tmpdir(), 'dead-drop-lists-out-'));
    try {
      const paths = await writePageLists(dir, out);
      assert.deepEqual(
        paths.map((p) => p.slice(out.length + 1)),
        ['dead-drop-page.sha256', 'dead-drop-cover.sha256'],
      );
    } finally {
      await rm(out, { recursive: true, force: true });
    }
  });

  test('a file no list names fails: a file the page newly loads joins the lists first', async () => {
    await writeFile(join(dir, 'extra.js'), 'x');
    await assert.rejects(pageLists(dir), /extra\.js: in no list/);
    await rm(join(dir, 'extra.js'));
    await writeFile(join(dir, 'cover', 'font.woff2'), 'x');
    await assert.rejects(pageLists(dir), /cover\/font\.woff2: in no list/);
  });

  test('a file a list names fails when missing', async () => {
    await rm(join(dir, 'pow-worker.js'));
    await assert.rejects(pageLists(dir), /pow-worker\.js is missing/);
  });

  test("the cover's page must hold its settings element once, empty, as the server fills it", async () => {
    const page = join(dir, 'cover', 'index.html');
    await writeFile(page, '<meta name="settings" content="eyJ2IjoxfQ" />\n');
    await assert.rejects(pageLists(dir), /exactly one settings element, empty/);
    await writeFile(page, '<p>no settings</p>\n');
    await assert.rejects(pageLists(dir), /exactly one settings element, empty/);
  });
});
