import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { describe, test } from 'node:test';
import {
  DROP_KEY_PATTERN,
  openToken,
  ServerSecrets,
  signToken,
} from '../../../server/domain/secrets.ts';
import { base64urlEncode, utf8Encode } from '../../../shared/encoding.ts';

const key = randomBytes(32);

describe('signed tokens', () => {
  test('round-trip', () => {
    const token = signToken('x1', key, { a: 1, b: 'two' });
    assert.match(token, /^x1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/);
    assert.deepEqual(openToken('x1', key, token), { a: 1, b: 'two' });
  });

  test('rejects another prefix, another key, tampering and junk', () => {
    const token = signToken('x1', key, { a: 1 });
    const [prefix, body, mac] = token.split('.') as [string, string, string];
    const otherBody = base64urlEncode(utf8Encode(JSON.stringify({ a: 2 })));
    const flipped = `${mac.slice(0, -1)}${mac.endsWith('A') ? 'B' : 'A'}`;
    for (const bad of [
      `y1.${body}.${mac}`,
      `${prefix}.${otherBody}.${mac}`,
      `${prefix}.${body}.${flipped}`,
      `${prefix}.${body}`,
      `${token}.extra`,
      '',
      'x1..',
    ]) {
      assert.equal(openToken('x1', key, bad), null, bad);
    }
    assert.equal(openToken('y1', key, token), null);
    assert.equal(openToken('x1', randomBytes(32), token), null);
  });

  test('a validly signed body that is not JSON is rejected, not thrown', () => {
    const body = base64urlEncode(utf8Encode('{nope'));
    const mac = base64urlEncode(createHmac('sha256', key).update(`x1.${body}`).digest());
    assert.equal(openToken('x1', key, `x1.${body}.${mac}`), null);
  });

  test('oversized tokens are rejected before any work', () => {
    const token = signToken('x1', key, { pad: 'a'.repeat(1000) });
    assert.ok(token.length > 1024);
    assert.equal(openToken('x1', key, token), null);
  });
});

describe('ServerSecrets', () => {
  test('derives independent subkeys and stable drop keys', () => {
    const secret = randomBytes(32);
    const a = new ServerSecrets(secret);
    const b = new ServerSecrets(secret);
    assert.notDeepEqual(a.powKey, a.ticketKey);
    assert.notDeepEqual(a.powKey, secret);
    const lookupId = randomBytes(32);
    const dropKey = a.dropKeyFor(lookupId);
    assert.match(dropKey, DROP_KEY_PATTERN);
    assert.equal(b.dropKeyFor(lookupId), dropKey);
    assert.notEqual(a.dropKeyFor(randomBytes(32)), dropKey);
    assert.notEqual(new ServerSecrets(randomBytes(32)).dropKeyFor(lookupId), dropKey);
  });

  test('derives a stable drop secret per drop and instance (review L9)', () => {
    const secret = randomBytes(32);
    const a = new ServerSecrets(secret);
    const lookupId = randomBytes(32);
    const dropSecret = a.dropSecretFor(lookupId);
    assert.equal(dropSecret.length, 32);
    assert.deepEqual(new ServerSecrets(secret).dropSecretFor(lookupId), dropSecret);
    assert.notDeepEqual(a.dropSecretFor(randomBytes(32)), dropSecret);
    assert.notDeepEqual(new ServerSecrets(randomBytes(32)).dropSecretFor(lookupId), dropSecret);
    // A subkey of its own: neither the folder name nor another purpose's output.
    assert.notEqual(dropSecret.toString('hex'), a.dropKeyFor(lookupId));
    for (const key of [a.powKey, a.ticketKey, secret]) {
      assert.notDeepEqual(createHmac('sha256', key).update(lookupId).digest(), dropSecret);
    }
  });

  test('requires a 32-byte secret', () => {
    assert.throws(() => new ServerSecrets(randomBytes(16)), RangeError);
  });
});
