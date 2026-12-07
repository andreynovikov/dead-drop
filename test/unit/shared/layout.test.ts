import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { CHUNK_SIZE, TAG_BYTES } from '../../../shared/contract.ts';
import {
  CIPHER_CHUNK_SIZE,
  chunkCount,
  cipherChunkOffset,
  cipherChunkSize,
  cipherSize,
  isFinalChunk,
  plainChunkRange,
  plainChunkSize,
} from '../../../shared/layout.ts';

describe('ciphertext layout', () => {
  const cases = [
    { size: 0, chunks: 1, last: 0 },
    { size: 1, chunks: 1, last: 1 },
    { size: CHUNK_SIZE - 1, chunks: 1, last: CHUNK_SIZE - 1 },
    { size: CHUNK_SIZE, chunks: 1, last: CHUNK_SIZE },
    { size: CHUNK_SIZE + 1, chunks: 2, last: 1 },
    { size: 3 * CHUNK_SIZE, chunks: 3, last: CHUNK_SIZE },
    { size: 1024 ** 3, chunks: 256, last: CHUNK_SIZE },
  ];

  for (const { size, chunks, last } of cases) {
    test(`size ${size}: ${chunks} chunk(s), last holds ${last} bytes`, () => {
      assert.equal(chunkCount(size), chunks);
      assert.equal(cipherSize(size), size + TAG_BYTES * chunks);
      assert.equal(plainChunkSize(size, chunks - 1), last);
      assert.equal(cipherChunkSize(size, chunks - 1), last + TAG_BYTES);
      assert.equal(isFinalChunk(size, chunks - 1), true);
      if (chunks > 1) {
        assert.equal(isFinalChunk(size, 0), false);
        assert.equal(cipherChunkSize(size, 0), CIPHER_CHUNK_SIZE);
      }
      let total = 0;
      for (let i = 0; i < chunks; i++) {
        const [start, end] = plainChunkRange(size, i);
        assert.equal(start, i * CHUNK_SIZE);
        total += end - start;
        assert.equal(cipherChunkOffset(size, i), i * CIPHER_CHUNK_SIZE);
      }
      assert.equal(total, size);
    });
  }

  test('rejects invalid sizes', () => {
    for (const size of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53]) {
      assert.throws(() => chunkCount(size), RangeError, String(size));
    }
  });

  test('rejects out-of-range chunk indexes', () => {
    for (const index of [-1, 1, 0.5, Number.NaN]) {
      assert.throws(() => cipherChunkSize(10, index), RangeError, String(index));
      assert.throws(() => isFinalChunk(10, index), RangeError, String(index));
      assert.throws(() => cipherChunkOffset(10, index), RangeError, String(index));
    }
  });
});
