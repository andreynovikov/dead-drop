import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  buildBlockList,
  clientIp,
  parseCidrList,
  rateLimitKey,
  rateLimitKeys,
} from '../../../server/lib/ip.ts';

describe('parseCidrList', () => {
  test('normalises bare addresses and keeps prefixes', () => {
    assert.deepEqual(parseCidrList(' 127.0.0.1, ::1 , 10.0.0.0/8,fd00::/8 '), [
      '127.0.0.1/32',
      '::1/128',
      '10.0.0.0/8',
      'fd00::/8',
    ]);
    assert.deepEqual(parseCidrList(''), []);
  });

  for (const bad of ['10.0.0.0/33', '::/129', 'localhost', '10.0.0.0/', '10.0.0.0/8/1', '1.2.3']) {
    test(`rejects ${bad}`, () => assert.throws(() => parseCidrList(bad), RangeError));
  }
});

describe('clientIp (trusted-proxy handling)', () => {
  const trusted = buildBlockList(parseCidrList('127.0.0.1, ::1, 172.16.0.0/12'));

  test('honours X-Real-IP from a trusted proxy', () => {
    assert.equal(clientIp('127.0.0.1', '203.0.113.7', trusted), '203.0.113.7');
    assert.equal(clientIp('172.17.0.1', '2001:db8::5', trusted), '2001:db8::5');
    assert.equal(clientIp('::1', '203.0.113.7', trusted), '203.0.113.7');
  });

  test('treats IPv4-mapped IPv6 peers like their IPv4 address', () => {
    assert.equal(clientIp('::ffff:127.0.0.1', '203.0.113.7', trusted), '203.0.113.7');
    assert.equal(clientIp('::ffff:198.51.100.2', undefined, trusted), '198.51.100.2');
  });

  test('ignores X-Real-IP from untrusted peers (no spoofing past the limiter)', () => {
    assert.equal(clientIp('198.51.100.2', '203.0.113.7', trusted), '198.51.100.2');
    assert.equal(clientIp('10.1.2.3', '127.0.0.1', trusted), '10.1.2.3');
  });

  test('ignores malformed or repeated headers', () => {
    assert.equal(clientIp('127.0.0.1', 'not-an-ip', trusted), '127.0.0.1');
    assert.equal(clientIp('127.0.0.1', ['1.1.1.1', '2.2.2.2'], trusted), '127.0.0.1');
    assert.equal(clientIp('127.0.0.1', '1.1.1.1, 2.2.2.2', trusted), '127.0.0.1');
  });

  test('no trusted proxies → always the TCP peer', () => {
    assert.equal(clientIp('127.0.0.1', '203.0.113.7', buildBlockList([])), '127.0.0.1');
  });

  test('missing peer address', () => {
    assert.equal(clientIp(undefined, '203.0.113.7', trusted), 'unknown');
  });
});

describe('rateLimitKey', () => {
  test('IPv4 addresses are their own bucket', () => {
    assert.equal(rateLimitKey('203.0.113.7'), '203.0.113.7');
  });

  test('IPv6 addresses share a bucket per /64', () => {
    const a = rateLimitKey('2001:db8:aa:bb:1:2:3:4');
    assert.equal(a, '2001:db8:aa:bb::/64');
    assert.equal(rateLimitKey('2001:0db8:00aa:00bb:ffff::1'), a);
    assert.equal(rateLimitKey('2001:db8:aa:bb::'), a);
    assert.notEqual(rateLimitKey('2001:db8:aa:bc::1'), a);
    assert.equal(rateLimitKey('::1'), '0:0:0:0::/64');
    assert.equal(rateLimitKey('fe80::1:2'), 'fe80:0:0:0::/64');
  });
});

describe('rateLimitKeys', () => {
  test('IPv4: the address alone', () => {
    assert.deepEqual(rateLimitKeys('203.0.113.7'), ['203.0.113.7']);
  });

  test('IPv6: the /64, the /56 and the /48, narrowest first', () => {
    const keys = rateLimitKeys('2001:db8:aa:bb12:1:2:3:4');
    assert.deepEqual(keys, ['2001:db8:aa:bb12::/64', '2001:db8:aa:bb00::/56', '2001:db8:aa::/48']);
    assert.deepEqual(rateLimitKeys('2001:0db8:00aa:bb12::'), keys, 'however it is written');
    assert.equal(rateLimitKeys('2001:db8:aa:bbff::1')[1], keys[1], 'same /56');
    assert.notEqual(rateLimitKeys('2001:db8:aa:bc12::1')[1], keys[1], 'another /56');
    assert.equal(rateLimitKeys('2001:db8:aa:ffff::1')[2], keys[2], 'same /48');
    assert.deepEqual(rateLimitKeys('::1'), ['0:0:0:0::/64', '0:0:0:0::/56', '0:0:0::/48']);
    assert.equal(rateLimitKey('2001:db8:aa:bb12::9'), keys[0]);
  });
});
