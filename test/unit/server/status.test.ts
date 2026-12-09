import assert from 'node:assert/strict';
import type { IncomingMessage } from 'node:http';
import { describe, test } from 'node:test';
import { isLocalRequest } from '../../../server/http/status.ts';

const request = (remoteAddress: string | undefined, headers: Record<string, string> = {}) =>
  ({ socket: { remoteAddress }, headers }) as unknown as Pick<
    IncomingMessage,
    'socket' | 'headers'
  >;

describe('isLocalRequest (GET /status, review M8)', () => {
  test('a loopback peer, IPv4, IPv6 or IPv4-mapped, is the machine itself', () => {
    for (const address of ['127.0.0.1', '127.8.9.10', '::1', '::ffff:127.0.0.1']) {
      assert.equal(isLocalRequest(request(address)), true, address);
    }
  });

  test('any other peer is not: another host, a Docker bridge, a trusted proxy range', () => {
    for (const address of [
      '10.0.0.1',
      '172.17.0.1',
      '192.168.1.5',
      '::ffff:10.0.0.1',
      '2001:db8::1',
    ]) {
      assert.equal(isLocalRequest(request(address)), false, address);
    }
    assert.equal(isLocalRequest(request(undefined)), false);
  });

  test('a request a proxy forwarded is not, though the proxy connects from loopback', () => {
    for (const header of ['x-real-ip', 'x-forwarded-for', 'forwarded']) {
      assert.equal(isLocalRequest(request('127.0.0.1', { [header]: '127.0.0.1' })), false, header);
    }
  });
});
