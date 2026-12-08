/**
 * Pages of other sites can't spend a visitor's rate-limit budgets (REVIEW.md L2): the API refuses
 * what a browser marks as cross-site, and each limited route first checks the headers that a
 * page can't send without a CORS preflight. Every budget here is tiny, so a single charge by a
 * refused request would make the real request that follows fail.
 */
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { ROUTES, UPLOAD_KEY_HEADER } from '../../shared/contract.ts';
import { addKeyWithCli } from '../helpers/cli.ts';
import { assertLogsFree, begin, dropSecrets, openDrop } from '../helpers/drops.ts';
import { rawRequest, startTestServer, type TestServer } from '../helpers/server.ts';

const JSON_TYPE = { 'content-type': 'application/json' };

describe('cross-site requests', () => {
  let server: TestServer;
  let key = '';

  before(async () => {
    server = await startTestServer({
      // One drop open (so 4 PoW challenges and 4 key checks) and one upload per hour.
      env: { DD_SESSIONS_PER_IP_HOUR: '1', DD_UPLOADS_PER_IP_HOUR: '1' },
      setup: async (dir) => {
        key = (await addKeyWithCli(dir, 'alice')).key;
      },
    });
  });
  after(() => server.close());

  const post = (path: string, headers: Record<string, string>, body = '{}') =>
    rawRequest(server.url, 'POST', path, headers, body);

  test('anything a browser marks as another site is refused, before any budget is spent', async () => {
    const foreign: Record<string, string>[] = [
      { 'sec-fetch-site': 'cross-site' },
      { 'sec-fetch-site': 'same-site' }, // another port or subdomain
      { 'sec-fetch-site': 'cross-site', origin: server.url }, // Sec-Fetch-Site decides
      { origin: 'https://evil.example' }, // a browser without Sec-Fetch-Site
      { origin: 'null' }, // a sandboxed frame or a file
    ];
    for (const headers of foreign) {
      for (let i = 0; i < 5; i++) {
        for (const path of [ROUTES.pow, ROUTES.session, ROUTES.keyCheck, ROUTES.uploads]) {
          const res = await post(path, { ...JSON_TYPE, [UPLOAD_KEY_HEADER]: key, ...headers });
          assert.equal(res.status, 400, `${path} ${JSON.stringify(headers)}`);
          assert.match(res.body, /"code":"BAD_REQUEST".*Cross-site/);
        }
      }
    }
    // Not even reading is allowed.
    const config = await rawRequest(server.url, 'GET', ROUTES.config, {
      'sec-fetch-site': 'cross-site',
    });
    assert.equal(config.status, 400);
  });

  test('what no-CORS requests can send is refused before the limits too', async () => {
    const plain = { 'content-type': 'text/plain' }; // what fetch(…, { mode: 'no-cors' }) sends
    for (let i = 0; i < 5; i++) {
      assert.equal((await post(ROUTES.pow, plain)).status, 400);
      assert.equal((await rawRequest(server.url, 'POST', ROUTES.pow)).status, 400, 'no type');
      assert.equal((await post(ROUTES.session, plain)).status, 400);
      const check = await post(ROUTES.keyCheck, plain);
      assert.match(check.body, /"code":"KEY_REQUIRED"/);
      const upload = await post(ROUTES.uploads, { ...plain, [UPLOAD_KEY_HEADER]: key });
      assert.match(upload.body, /"code":"TICKET_INVALID"/);
    }
  });

  test("the app's own requests pass, and every budget is still whole", async () => {
    const same = await rawRequest(server.url, 'GET', ROUTES.config, {
      'sec-fetch-site': 'same-origin',
      origin: server.url,
    });
    assert.equal(same.status, 200);
    // A browser that sends only Origin: ours, whatever port nginx dropped from Host.
    const host = new URL(server.url).hostname;
    const byOrigin = await rawRequest(server.url, 'GET', ROUTES.config, {
      origin: `https://${host}:8443`,
      host,
    });
    assert.equal(byOrigin.status, 200);
    const typed = await rawRequest(server.url, 'GET', ROUTES.config, { 'sec-fetch-site': 'none' });
    assert.equal(typed.status, 200, 'an address typed into the browser');

    // The single drop open, key check and upload of the hour all still work.
    const drop = await openDrop(server);
    const checked = await drop.api.checkKey(key);
    assert.equal(checked.ok, true);
    const started = await begin(drop, key, 10);
    assertLogsFree(server, [key, started.uploadId, started.fileId, ...dropSecrets(drop)]);
  });
});
