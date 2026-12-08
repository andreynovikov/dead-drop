/**
 * A proxy setup that fails silently is logged, once (REVIEW.md M9): a trusted peer that sends no
 * X-Real-IP (every client then shares the proxy's rate limits), and X-Real-IP from a peer that
 * isn't trusted (a proxy missing from DD_TRUSTED_PROXIES, or the app's port reachable from
 * outside). Neither line names an address.
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { HEALTH_PATH, ROUTES } from '../../shared/contract.ts';
import { assertLogsFree } from '../helpers/drops.ts';
import { rawRequest, startTestServer, type TestServer } from '../helpers/server.ts';

const CLIENT = '203.0.113.77';
const events = (server: TestServer, event: string) =>
  server.logs.filter((line) => line.event === event);

describe('proxy setup warnings', () => {
  test('a trusted peer without X-Real-IP: one warning, however many requests', async () => {
    const server = await startTestServer(); // trusts loopback, as by default
    try {
      await rawRequest(server.url, 'GET', HEALTH_PATH);
      assert.deepEqual(events(server, 'proxy.no_header'), [], 'only API requests count');
      for (let i = 0; i < 3; i++) await rawRequest(server.url, 'GET', ROUTES.config);
      const [line, ...more] = events(server, 'proxy.no_header');
      assert.equal(line?.level, 'warn');
      assert.equal(more.length, 0);
      await rawRequest(server.url, 'GET', ROUTES.config, { 'x-real-ip': CLIENT });
      assert.deepEqual(
        events(server, 'proxy.untrusted'),
        [],
        'the header from a trusted peer is fine',
      );
      assertLogsFree(server, [CLIENT, '127.0.0.1']);
    } finally {
      await server.close();
    }
  });

  test('X-Real-IP from a peer that isn’t trusted: one warning', async () => {
    const server = await startTestServer({ env: { DD_TRUSTED_PROXIES: '' } });
    try {
      for (let i = 0; i < 3; i++) {
        await rawRequest(server.url, 'GET', ROUTES.config, { 'x-real-ip': CLIENT });
      }
      const [line, ...more] = events(server, 'proxy.untrusted');
      assert.equal(line?.level, 'warn');
      assert.equal(more.length, 0);
      await rawRequest(server.url, 'GET', ROUTES.config);
      assert.deepEqual(events(server, 'proxy.no_header'), [], 'nothing is trusted');
      assertLogsFree(server, [CLIENT, '127.0.0.1']);
    } finally {
      await server.close();
    }
  });
});
