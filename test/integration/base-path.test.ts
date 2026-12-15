/**
 * DD_BASE_PATH: the app served under a path of a shared site. Everything it serves (the page,
 * the API, /healthz) lives below the base path; nothing outside it is answered but /healthz to the
 * machine itself (M18), and the browser's own client code reaches the server through the base path
 * alone.
 */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import type { PublicConfig } from '../../shared/contract.ts';
import type { Fetch } from '../../web/src/core/api.ts';
import { BlobSink, downloadFile } from '../../web/src/core/download.ts';
import { uploadFile } from '../../web/src/core/upload.ts';
import { addKeyWithCli } from '../helpers/cli.ts';
import { assertLogsFree, dropSecrets, openDrop } from '../helpers/drops.ts';
import { rawRequest, startTestServer, type TestServer } from '../helpers/server.ts';

const BASE = '/tools/drop';

describe('serving under DD_BASE_PATH', () => {
  let server: TestServer;
  let key: string;
  const secrets: string[] = [];

  before(async () => {
    server = await startTestServer({
      env: { DD_BASE_PATH: `${BASE}/` },
      setup: async (dir) => {
        key = (await addKeyWithCli(dir, 'alice')).key;
        const web = join(dir, 'web');
        await mkdir(web, { recursive: true });
        await writeFile(join(web, 'index.html'), '<!doctype html><title>Dead Drop</title>');
        await writeFile(join(web, 'app.js'), 'console.log(1);');
        await writeFile(join(dir, 'outside.js'), 'outside web dir');
      },
    });
    secrets.push(key);
  });

  after(() => server.close());

  test('the app URL includes the base path, normalised', () => {
    assert.equal(server.services.config.basePath, BASE);
    assert.equal(server.appUrl, `${server.url}${BASE}/`);
  });

  test('the page, its assets, /healthz and the API answer below the base path', async () => {
    const index = await fetch(`${server.url}${BASE}/`);
    assert.equal(index.status, 200);
    assert.match(await index.text(), /<title>Dead Drop<\/title>/);

    const js = await fetch(`${server.url}${BASE}/app.js`);
    assert.equal(js.status, 200);
    assert.equal(js.headers.get('content-type'), 'text/javascript; charset=utf-8');
    await js.arrayBuffer();

    const health = await fetch(`${server.url}${BASE}/healthz`);
    assert.deepEqual(await health.json(), { ok: true, version: '0.0.0-test' });

    const config = await fetch(`${server.url}${BASE}/api/v1/config`);
    assert.equal(config.status, 200);
    assert.equal(((await config.json()) as PublicConfig).uploadsEnabled, true);

    const unknown = await fetch(`${server.url}${BASE}/api/v1/nope`);
    assert.equal(unknown.status, 404);
    assert.equal(((await unknown.json()) as { error: { code: string } }).error.code, 'NOT_FOUND');
  });

  test('the base path without its slash redirects to it, to a fixed target', async () => {
    for (const method of ['GET', 'HEAD']) {
      for (const path of [BASE, `${BASE}?next=//evil.example`]) {
        const res = await rawRequest(server.url, method, path, { Host: 'evil.example' });
        assert.equal(res.status, 301, `${method} ${path}`);
        assert.equal(res.headers.location, `${BASE}/`, `${method} ${path}`);
      }
    }
    const post = await rawRequest(server.url, 'POST', BASE);
    assert.equal(post.status, 405);
    assert.equal(post.headers.allow, 'GET, HEAD');
  });

  // Docker's health check asks at the root, so it needn't know the base path (M18): the machine
  // itself gets an answer there, and nobody behind a proxy does.
  test('the root’s /healthz answers only the machine itself', async () => {
    const local = await rawRequest(server.url, 'GET', '/healthz');
    assert.equal(local.status, 200);
    assert.deepEqual(JSON.parse(local.body), { ok: true, version: server.services.version });
    assert.equal((await rawRequest(server.url, 'HEAD', '/healthz')).status, 200);
    assert.equal((await rawRequest(server.url, 'POST', '/healthz')).status, 405);
    for (const header of ['x-real-ip', 'x-forwarded-for', 'forwarded']) {
      const proxied = await rawRequest(server.url, 'GET', '/healthz', { [header]: '203.0.113.9' });
      assert.equal(proxied.status, 404, header);
      assert.doesNotMatch(proxied.body, /"ok"/);
    }
    for (const path of ['/healthz/', '/tools/healthz', '/healthz/x']) {
      assert.equal((await rawRequest(server.url, 'GET', path)).status, 404, path);
    }
  });

  // The web dir holds index.html and app.js, and the API exists: none of it may answer here.
  for (const path of [
    '/',
    '/index.html',
    '/app.js',
    '/api/v1/config',
    '/tools/',
    '/tools/dropbox/app.js',
    '/tools/drop.js',
    '/tools/drop%2Fapp.js',
    `${BASE}/..%2f..%2foutside.js`,
    `${BASE}//app.js`,
  ]) {
    test(`does not serve ${path}`, async () => {
      const res = await rawRequest(server.url, 'GET', path);
      assert.equal(res.status, 404);
      assert.doesNotMatch(res.body, /Dead Drop|console\.log|outside web dir|"ok"|kdf/);
    });
  }

  // Climbing out of the base never gets that far: such paths are refused as non-canonical.
  for (const path of [
    `${BASE}/../app.js`,
    `${BASE}/%2e%2e/app.js`,
    `${BASE}/../../api/v1/config`,
    `${BASE}/../../outside.js`,
  ]) {
    test(`refuses ${path} with 400`, async () => {
      const res = await rawRequest(server.url, 'GET', path);
      assert.equal(res.status, 400);
      assert.doesNotMatch(res.body, /Dead Drop|console\.log|outside web dir|"ok"|kdf/);
    });
  }

  test('redirects and refusals carry the security headers too', async () => {
    for (const path of [BASE, '/', '/api/v1/config']) {
      const res = await rawRequest(server.url, 'GET', path);
      assert.match(String(res.headers['content-security-policy']), /default-src 'self'/, path);
      assert.equal(res.headers['x-content-type-options'], 'nosniff', path);
      assert.equal(res.headers['referrer-policy'], 'no-referrer', path);
    }
  });

  test('the browser’s client uploads and downloads through the base path alone', async () => {
    const urls: string[] = [];
    const recording: Fetch = (url, init) => {
      urls.push(url);
      return fetch(url, init);
    };
    const drop = await openDrop(server, { fetch: recording });
    secrets.push(...dropSecrets(drop));

    const bytes = randomBytes(4 * 1024 * 1024 + 1); // two chunks
    const source = new File([bytes], 'under a base path.bin', { lastModified: 0 });
    const info = await uploadFile(drop.session, source, { key, ttlSeconds: 3600, burn: false });
    secrets.push(info.id);

    const reader = await openDrop(server, { password: drop.password, fetch: recording });
    secrets.push(reader.session.ticket);
    assert.deepEqual(
      reader.session.files.map((f) => f.id),
      [info.id],
    );
    let sink: BlobSink | undefined;
    await downloadFile(reader.session, info, (meta) => {
      sink = new BlobSink(meta.type);
      return sink;
    });
    const blob = (sink as BlobSink | undefined)?.blob();
    assert.ok(blob);
    assert.ok(Buffer.from(await blob.arrayBuffer()).equals(bytes));

    // config, pow, session, uploads, chunks, complete, files, chunk GETs: all below the base.
    assert.ok(urls.length >= 10, `only ${urls.length} requests recorded`);
    for (const url of urls) assert.ok(url.startsWith(`${server.url}${BASE}/api/v1/`), url);
  });

  test('logs never contain tickets, IDs, keys or the client address', () => {
    assertLogsFree(server, secrets);
  });
});
