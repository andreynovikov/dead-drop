/** The PNG chunks' checksums (shared/checksums.ts, M14) against Node's zlib, whole and in parts. */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { deflateSync, crc32 as zlibCrc32 } from 'node:zlib';
import { adler32, crc32 } from '../../../shared/checksums.ts';

/** zlib's Adler-32 of `bytes`: the last four bytes of its stream, big-endian. */
function zlibAdler32(bytes: Uint8Array): number {
  const stream = deflateSync(bytes, { level: 0 });
  return stream.readUInt32BE(stream.length - 4);
}

const SAMPLES = [0, 1, 7, 8, 9, 63, 5552, 5553, 70_001, 1 << 20].map(
  (length) => new Uint8Array(randomBytes(length)),
);

test('CRC-32 is zlib’s, whole and continued across any split', () => {
  for (const bytes of SAMPLES) {
    const whole = crc32(bytes);
    assert.equal(whole, zlibCrc32(bytes), `${bytes.length} bytes`);
    for (const at of [0, 1, 3, 8, Math.floor(bytes.length / 2), bytes.length]) {
      if (at > bytes.length) continue;
      assert.equal(
        crc32(bytes.subarray(at), crc32(bytes.subarray(0, at))),
        whole,
        `split at ${at}`,
      );
    }
  }
  assert.equal(crc32(new TextEncoder().encode('IEND')), 0xae426082);
});

test('Adler-32 is zlib’s, whole and continued across any split, past the sums’ modulo', () => {
  // All 0xff: the sums grow fastest, so a late modulo would show.
  const worst = new Uint8Array(70_000).fill(0xff);
  for (const bytes of [...SAMPLES, worst]) {
    const whole = adler32(bytes);
    assert.equal(whole, zlibAdler32(bytes), `${bytes.length} bytes`);
    for (const at of [1, 5552, Math.floor(bytes.length / 3)]) {
      if (at > bytes.length) continue;
      const split = adler32(bytes.subarray(at), adler32(bytes.subarray(0, at)));
      assert.equal(split, whole, `split at ${at}`);
    }
  }
  assert.equal(adler32(new Uint8Array(0)), 1);
});
