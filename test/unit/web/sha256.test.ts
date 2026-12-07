import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { describe, test } from 'node:test';
import { bytesToHex, utf8Encode } from '../../../shared/encoding.ts';
import { sha256 } from '../../../web/src/core/sha256.ts';

const reference = (data: Uint8Array): string => createHash('sha256').update(data).digest('hex');

describe('sha256 (pure TS)', () => {
  test('FIPS 180-4 / NIST vectors', () => {
    const vectors: Record<string, string> = {
      '': 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
      abc: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
      abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq:
        '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1',
    };
    for (const [input, digest] of Object.entries(vectors)) {
      assert.equal(bytesToHex(sha256(utf8Encode(input))), digest, JSON.stringify(input));
    }
  });

  test('matches node:crypto for every length 0..300 (covers all padding boundaries)', () => {
    for (let len = 0; len <= 300; len++) {
      const data = new Uint8Array(randomBytes(len));
      assert.equal(bytesToHex(sha256(data)), reference(data), `len ${len}`);
    }
  });

  test('matches node:crypto on a 1 MiB input and on an offset subarray view', () => {
    const big = new Uint8Array(randomBytes(1024 * 1024 + 7));
    assert.equal(bytesToHex(sha256(big)), reference(big));
    const view = big.subarray(3, 3 + 1000);
    assert.equal(bytesToHex(sha256(view)), reference(view));
  });
});
