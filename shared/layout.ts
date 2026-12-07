/**
 * Ciphertext layout of an uploaded file (format v1), derived purely from its plaintext size.
 * The server uses it to validate chunk lengths and offsets; the client uses it to slice and
 * to decide which chunk carries the "final" flag.
 */
import { CHUNK_SIZE, TAG_BYTES } from './contract.ts';

export const CIPHER_CHUNK_SIZE = CHUNK_SIZE + TAG_BYTES;

function assertSize(size: number): void {
  if (!Number.isSafeInteger(size) || size < 0) {
    throw new RangeError(`invalid plaintext size: ${size}`);
  }
}

/** A 0-byte file still has one (empty, final) chunk, so truncation is always detectable. */
export function chunkCount(size: number): number {
  assertSize(size);
  return Math.max(1, Math.ceil(size / CHUNK_SIZE));
}

export function cipherSize(size: number): number {
  return size + TAG_BYTES * chunkCount(size);
}

function assertIndex(size: number, index: number): number {
  const count = chunkCount(size);
  if (!Number.isInteger(index) || index < 0 || index >= count) {
    throw new RangeError(`chunk index ${index} out of range for ${count} chunk(s)`);
  }
  return count;
}

export function isFinalChunk(size: number, index: number): boolean {
  return index === assertIndex(size, index) - 1;
}

/** [start, end) of chunk `index` in the plaintext. */
export function plainChunkRange(size: number, index: number): readonly [number, number] {
  assertIndex(size, index);
  const start = index * CHUNK_SIZE;
  return [start, Math.min(size, start + CHUNK_SIZE)];
}

export function plainChunkSize(size: number, index: number): number {
  const [start, end] = plainChunkRange(size, index);
  return end - start;
}

export function cipherChunkSize(size: number, index: number): number {
  return plainChunkSize(size, index) + TAG_BYTES;
}

/** Byte offset of chunk `index` inside the stored ciphertext blob. */
export function cipherChunkOffset(size: number, index: number): number {
  assertIndex(size, index);
  return index * CIPHER_CHUNK_SIZE;
}
