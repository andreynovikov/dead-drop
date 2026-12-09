import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, test } from 'node:test';
import {
  embeddedSource,
  resolveStaticPath,
  type StaticSource,
  serveStatic,
} from '../../../server/http/static.ts';
import { utf8Encode } from '../../../shared/encoding.ts';

const WEB = '/srv/web';

const rejected: Record<string, string> = {
  'parent traversal': '/../package.json',
  'encoded traversal': '/%2e%2e/package.json',
  'encoded slash traversal': '/assets%2f..%2f..%2fpackage.json',
  'backslash traversal': '/..%5cpackage.json',
  'hidden file': '/.env.js',
  'hidden directory': '/.git/config.json',
  'empty segment': '//app.js',
  'trailing slash': '/assets/',
  'NUL byte': '/app.js%00.css',
  'malformed escape': '/%E0%A4%A.js',
  'unknown extension': '/server.ts',
  'no extension': '/README',
  'prototype key as extension': '/x.constructor',
};

describe('resolveStaticPath', () => {
  test('maps / to index.html', () => {
    assert.equal(resolveStaticPath(WEB, '/'), '/srv/web/index.html');
  });

  test('serves known asset types, including nested paths', () => {
    assert.equal(resolveStaticPath(WEB, '/app.js'), '/srv/web/app.js');
    assert.equal(resolveStaticPath(WEB, '/styles.css'), '/srv/web/styles.css');
    assert.equal(resolveStaticPath(WEB, '/assets/icon.svg'), '/srv/web/assets/icon.svg');
  });

  for (const [label, path] of Object.entries(rejected)) {
    test(`rejects ${label}: ${path}`, () => {
      assert.equal(resolveStaticPath(WEB, path), null);
    });
  }
});

describe('the page built into the single file (M10)', () => {
  const files = new Map<string, Uint8Array>([
    ['index.html', utf8Encode('<!doctype html><title>x</title>')],
    ['app.js', utf8Encode('console.log(1);')],
    ['assets/icon.svg', utf8Encode('<svg xmlns="http://www.w3.org/2000/svg"/>')],
    // Held, but never answered: the same checks as a folder's come first.
    ['.env.js', utf8Encode('hidden')],
    ['.git/config.json', utf8Encode('{}')],
    ['notes.txt', utf8Encode('unknown type')],
    ['server.ts', utf8Encode('source')],
  ]);
  const source = embeddedSource(files);

  test('answers the names it holds, with their size and type', async () => {
    for (const [path, name, type] of [
      ['/', 'index.html', 'text/html; charset=utf-8'],
      ['/index.html', 'index.html', 'text/html; charset=utf-8'],
      ['/app.js', 'app.js', 'text/javascript; charset=utf-8'],
      ['/assets/icon.svg', 'assets/icon.svg', 'image/svg+xml'],
      ['/assets%2Ficon.svg', 'assets/icon.svg', 'image/svg+xml'],
    ] as const) {
      const file = await source.find(path);
      assert.ok(file, path);
      assert.equal(file.size, files.get(name)?.length);
      assert.equal(file.contentType, type);
    }
  });

  test('answers no other name', async () => {
    for (const path of [
      ...Object.values(rejected),
      '/notes.txt',
      '/missing.js',
      '/App.js',
      '/app.js/',
      '/assets',
      '/constructor.js',
      '/__proto__.js',
      '/hasOwnProperty.html',
    ]) {
      assert.equal(await source.find(path), null, path);
    }
  });

  test('the ETag is a hash of the contents', async () => {
    const etag = async (s: StaticSource, path: string) => (await s.find(path))?.etag;
    const same = embeddedSource(new Map([['other.js', utf8Encode('console.log(1);')]]));
    const changed = embeddedSource(new Map([['app.js', utf8Encode('console.log(2);')]]));
    const tag = await etag(source, '/app.js');
    assert.match(tag ?? '', /^"[0-9a-f]{32}"$/);
    assert.equal(await etag(same, '/other.js'), tag);
    assert.notEqual(await etag(changed, '/app.js'), tag);
    assert.notEqual(await etag(source, '/index.html'), tag);
  });

  describe('over HTTP', () => {
    const server = createServer((req, res) => {
      const { pathname } = new URL(req.url ?? '/', 'http://localhost');
      serveStatic(source, pathname, req, res).then((served) => {
        if (!served) res.writeHead(404).end();
      });
    });
    let base = '';

    before(async () => {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });
    after(() => server.close());

    test('200 with the bytes, their length, type and ETag, and revalidation', async () => {
      const res = await fetch(`${base}/app.js`);
      assert.equal(res.status, 200);
      assert.equal(await res.text(), 'console.log(1);');
      assert.equal(res.headers.get('content-length'), '15');
      assert.equal(res.headers.get('content-type'), 'text/javascript; charset=utf-8');
      assert.equal(res.headers.get('cache-control'), 'no-cache');
      const etag = res.headers.get('etag') ?? '';
      assert.equal(etag, (await source.find('/app.js'))?.etag);

      const again = await fetch(`${base}/app.js`, { headers: { 'If-None-Match': etag } });
      assert.equal(again.status, 304);
      assert.equal(await again.text(), '');
      const stale = await fetch(`${base}/app.js`, { headers: { 'If-None-Match': '"0"' } });
      assert.equal(stale.status, 200);
    });

    test('HEAD has the headers and no body', async () => {
      const res = await fetch(`${base}/`, { method: 'HEAD' });
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('content-length'), String(files.get('index.html')?.length));
      assert.equal(res.headers.get('content-type'), 'text/html; charset=utf-8');
      assert.equal(await res.text(), '');
    });

    test('names it doesn’t answer fall through (404 here)', async () => {
      assert.equal((await fetch(`${base}/missing.js`)).status, 404);
      assert.equal((await fetch(`${base}/notes.txt`)).status, 404);
    });
  });
});
