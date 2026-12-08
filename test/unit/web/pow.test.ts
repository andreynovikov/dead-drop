import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { describe, test } from 'node:test';
import { bytesToHex } from '../../../shared/encoding.ts';
import {
  assertDifficulty,
  leadingZeroBits,
  PowHasher,
  powDigest,
  powSeed,
  solvePow,
  verifyPow,
} from '../../../web/src/core/pow.ts';

/** Independent implementation of the construction documented in shared/contract.ts. */
function referenceDigest(token: string, nonce: number): string {
  const seed = createHash('sha256').update(token, 'utf8').digest();
  const n = Buffer.alloc(8);
  n.writeBigUInt64BE(BigInt(nonce));
  return createHash('sha256').update(seed).update(n).digest('hex');
}

describe('proof of work', () => {
  test('leadingZeroBits', () => {
    assert.equal(leadingZeroBits(new Uint8Array([0x80])), 0);
    assert.equal(leadingZeroBits(new Uint8Array([0x01])), 7);
    assert.equal(leadingZeroBits(new Uint8Array([0x00, 0x00, 0x0f])), 20);
    assert.equal(leadingZeroBits(new Uint8Array([0, 0])), 16);
  });

  test('digest construction matches an independent node:crypto implementation', () => {
    const token = 'eyJ0ZXN0Ijp0cnVlfQ.signature';
    for (const nonce of [
      0,
      1,
      255,
      2 ** 32 - 1,
      2 ** 32,
      2 ** 40 + 12345,
      Number.MAX_SAFE_INTEGER,
    ]) {
      assert.equal(bytesToHex(powDigest(powSeed(token), nonce)), referenceDigest(token, nonce));
    }
  });

  test('the single-block hot path agrees with the reference digest', () => {
    for (let round = 0; round < 20; round++) {
      const seed = new Uint8Array(randomBytes(32));
      const hasher = new PowHasher(seed);
      for (const nonce of [0, round, 2 ** 32 + round, 2 ** 52 + round]) {
        const expected = leadingZeroBits(powDigest(seed, nonce));
        assert.equal(hasher.leadingZeros(nonce), expected);
        for (const d of [0, expected, expected + 1, 31, 32, 33, 64]) {
          assert.equal(hasher.meets(nonce, d), expected >= d, `nonce ${nonce} d ${d}`);
        }
      }
    }
  });

  test('solve → verify round trip, and verification is exact', async () => {
    const token = 'challenge-token';
    const difficulty = 12;
    const nonce = await solvePow(token, difficulty);
    assert.ok(verifyPow(token, nonce, difficulty));
    assert.ok(leadingZeroBits(powDigest(powSeed(token), nonce)) >= difficulty);
    // Every nonce below the solution must fail, so the solver returned the first valid one.
    for (let n = 0; n < nonce; n++) assert.equal(verifyPow(token, n, difficulty), false);
    // A solution for one token is meaningless for another.
    assert.equal(
      verifyPow('other-token', nonce, difficulty),
      leadingZeroBits(powDigest(powSeed('other-token'), nonce)) >= difficulty,
    );
  });

  test('difficulty 0 accepts the start nonce immediately', async () => {
    assert.equal(await solvePow('t', 0, { startNonce: 42 }), 42);
  });

  test('verify rejects malformed nonces', () => {
    for (const nonce of [-1, 1.5, Number.NaN, 2 ** 53, Number.POSITIVE_INFINITY]) {
      assert.equal(verifyPow('t', nonce, 0), false, String(nonce));
    }
  });

  test('invalid difficulty is rejected', () => {
    for (const d of [-1, 65, 1.5, Number.NaN]) {
      assert.throws(() => assertDifficulty(d), RangeError);
      assert.throws(() => verifyPow('t', 0, d), RangeError);
    }
  });

  test('solving can be aborted and reports progress', async () => {
    const controller = new AbortController();
    let reported = 0;
    const solving = solvePow('t', 60, {
      signal: controller.signal,
      batchSize: 10_000,
      onProgress: (n) => {
        reported = n;
      },
    });
    setTimeout(() => controller.abort(), 30);
    await assert.rejects(solving, { name: 'AbortError' });
    assert.ok(reported > 0);
  });

  test('throughput (diagnostic only)', (t) => {
    const hasher = new PowHasher(new Uint8Array(32));
    const n = 300_000;
    const start = performance.now();
    for (let i = 0; i < n; i++) hasher.meets(i, 64);
    const perSecond = Math.round(n / ((performance.now() - start) / 1000));
    t.diagnostic(
      `~${(perSecond / 1e6).toFixed(2)} M hashes/s (the default, difficulty 19, takes ≈ 0.5M attempts)`,
    );
  });
});
