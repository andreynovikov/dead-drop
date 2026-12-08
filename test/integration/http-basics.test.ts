import assert from 'node:assert/strict';
import { mkdir, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { KEEP_ALIVE_TIMEOUT_MS } from '../../server/http/server.ts';
import { rawRequest, startTestServer, type TestServer } from '../helpers/server.ts';

const JSON_TYPE = { 'content-type': 'application/json' };

describe('HTTP basics', () => {
  let server: TestServer;

  before(async () => {
    server = await startTestServer();
    const web = join(server.dataDir, 'web');
    await mkdir(web, { recursive: true });
    await writeFile(join(web, 'index.html'), '<!doctype html><title>Dead Drop</title>');
    await writeFile(join(web, 'app.js'), 'console.log(1);');
    await writeFile(join(web, '.secret.js'), 'nope');
    await writeFile(join(server.dataDir, 'outside.js'), 'outside web dir');
  });

  after(() => server.close());

  test('GET /healthz returns ok + version, uncached', async () => {
    const res = await fetch(`${server.url}/healthz`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await res.json(), { ok: true, version: '0.0.0-test' });
  });

  test('keeps an idle connection for KEEP_ALIVE_TIMEOUT_MS, and says so', async () => {
    // Proxies must close idle connections sooner (test/unit/deploy/nginx.test.ts).
    const res = await rawRequest(server.url, 'GET', '/healthz', { Connection: 'keep-alive' });
    assert.equal(res.headers['keep-alive'], `timeout=${KEEP_ALIVE_TIMEOUT_MS / 1000}`);
  });

  test('every response carries the security headers', async () => {
    for (const path of ['/', '/healthz', '/api/v1/nope', '/missing.js']) {
      const res = await fetch(`${server.url}${path}`);
      const csp = res.headers.get('content-security-policy') ?? '';
      assert.match(csp, /default-src 'self'/, path);
      assert.match(csp, /frame-ancestors 'none'/, path);
      assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval/, path);
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff', path);
      assert.equal(res.headers.get('referrer-policy'), 'no-referrer', path);
    }
  });

  test('the CSP allows nothing beyond the page’s own origin', async () => {
    const csp = (await fetch(`${server.url}/`)).headers.get('content-security-policy') ?? '';
    const directives = new Map(
      csp.split(';').map((d) => {
        const [name = '', ...sources] = d.trim().split(/\s+/);
        return [name, sources] as const;
      }),
    );
    // No host, scheme (data:, blob:, https:), wildcard, hash, nonce or 'unsafe-*' anywhere.
    for (const [name, sources] of directives) {
      for (const source of sources)
        assert.ok(["'self'", "'none'"].includes(source), `${name} ${source}`);
    }
    for (const name of ['default-src', 'script-src', 'style-src', 'connect-src', 'worker-src']) {
      assert.deepEqual(directives.get(name), ["'self'"], name);
    }
    // base-uri, form-action and frame-ancestors don't fall back to default-src at all.
    for (const name of ['object-src', 'base-uri', 'form-action', 'frame-ancestors']) {
      assert.deepEqual(directives.get(name), ["'none'"], name);
    }
  });

  test('serves index.html at / and assets with the right types', async () => {
    const index = await fetch(`${server.url}/`);
    assert.equal(index.status, 200);
    assert.equal(index.headers.get('content-type'), 'text/html; charset=utf-8');
    assert.match(await index.text(), /<title>Dead Drop<\/title>/);

    const js = await fetch(`${server.url}/app.js`);
    assert.equal(js.headers.get('content-type'), 'text/javascript; charset=utf-8');
  });

  test('ETag revalidation returns 304', async () => {
    const first = await fetch(`${server.url}/app.js`);
    const etag = first.headers.get('etag');
    assert.ok(etag);
    await first.arrayBuffer();
    const second = await fetch(`${server.url}/app.js`, { headers: { 'If-None-Match': etag } });
    assert.equal(second.status, 304);
  });

  test('HEAD returns headers without a body', async () => {
    const res = await rawRequest(server.url, 'HEAD', '/');
    assert.equal(res.status, 200);
    assert.equal(res.body, '');
  });

  for (const path of ['/.secret.js', '/nope.js', '/a/', '/a//app.js']) {
    test(`does not serve ${path}`, async () => {
      const res = await rawRequest(server.url, 'GET', path);
      assert.equal(res.status, 404);
      assert.doesNotMatch(res.body, /outside web dir|nope/);
    });
  }

  // Paths no browser sends get 400 before any routing: nginx may have read them differently.
  for (const path of [
    '/../outside.js',
    '/%2e%2e/outside.js',
    '/x/../app.js',
    '/api\\v1/config',
    '/api\\v1/session',
    '//localhost/app.js',
    '//[',
    '/app.js#x',
  ]) {
    test(`refuses the non-canonical path ${path} with 400`, async () => {
      const res = await rawRequest(server.url, 'GET', path);
      assert.equal(res.status, 400);
      assert.deepEqual(JSON.parse(res.body), {
        error: { code: 'BAD_REQUEST', message: 'Malformed request path' },
      });
      assert.match(String(res.headers['content-security-policy']), /default-src 'self'/);
    });
  }

  test('unknown API routes get a JSON error envelope', async () => {
    const res = await fetch(`${server.url}/api/v1/nope`);
    assert.equal(res.status, 404);
    assert.deepEqual(await res.json(), {
      error: { code: 'NOT_FOUND', message: 'Unknown API endpoint' },
    });
  });

  test('non-GET methods on static paths are rejected with Allow', async () => {
    const res = await fetch(`${server.url}/`, { method: 'POST' });
    assert.equal(res.status, 405);
    assert.equal(res.headers.get('allow'), 'GET, HEAD');
    assert.equal(
      ((await res.json()) as { error: { code: string } }).error.code,
      'METHOD_NOT_ALLOWED',
    );
  });
});

describe('non-canonical paths', () => {
  let server: TestServer;

  // One session per hour, so 4 proof-of-work challenges.
  before(async () => {
    server = await startTestServer({ env: { DD_SESSIONS_PER_IP_HOUR: '1' } });
  });

  after(() => server.close());

  test('never reach the API, so they spend nothing from its rate limits', async () => {
    // Before, `/api\v1/pow` was served as `/api/v1/pow` (nginx had applied no API limits to it).
    for (let i = 0; i < 10; i++) {
      assert.equal((await rawRequest(server.url, 'POST', '/api\\v1/pow', JSON_TYPE)).status, 400);
    }
    for (let i = 0; i < 4; i++) {
      assert.equal((await rawRequest(server.url, 'POST', '/api/v1/pow', JSON_TYPE)).status, 200);
    }
    assert.equal((await rawRequest(server.url, 'POST', '/api/v1/pow', JSON_TYPE)).status, 429);
  });
});

describe('startTestServer', () => {
  test('a server that refuses to start leaves no temp dir behind', async () => {
    let dataDir = '';
    await assert.rejects(
      startTestServer({
        // drops/ with data but no instance.json: the orphan protection refuses to start.
        setup: async (dir) => {
          dataDir = dir;
          await mkdir(join(dir, 'drops', 'a'.repeat(64)), { recursive: true });
        },
      }),
      /instance\.json is missing/,
    );
    assert.ok(dataDir);
    await assert.rejects(stat(dataDir), { code: 'ENOENT' });
  });
});
