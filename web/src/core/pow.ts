/**
 * Proof-of-work (see shared/contract.ts for the construction):
 *   seed = SHA-256(UTF-8(token)); digest = SHA-256(seed ‖ u64be(nonce)); valid ⇔ ≥ difficulty leading 0 bits.
 * seed ‖ nonce is 40 bytes, so each attempt is a single SHA-256 block: the hot loop only rewrites
 * two message words and runs one compression.
 */
import { MAX_POW_DIFFICULTY } from '../../../shared/contract.ts';
import { type Bytes, concatBytes, utf8Encode } from '../../../shared/encoding.ts';
import { compress, SHA256_INITIAL_STATE, sha256 } from './sha256.ts';

const TWO_POW_32 = 0x1_0000_0000;
const SEED_BYTES = 32;

export function assertDifficulty(difficulty: number): void {
  if (!Number.isInteger(difficulty) || difficulty < 0 || difficulty > MAX_POW_DIFFICULTY) {
    throw new RangeError(`invalid proof-of-work difficulty: ${difficulty}`);
  }
}

function isValidNonce(nonce: number): boolean {
  return Number.isSafeInteger(nonce) && nonce >= 0;
}

export function powSeed(token: string): Bytes {
  return sha256(utf8Encode(token));
}

function u64be(value: number): Bytes {
  const out = new Uint8Array(8);
  const view = new DataView(out.buffer);
  view.setUint32(0, Math.floor(value / TWO_POW_32));
  view.setUint32(4, value >>> 0);
  return out;
}

/** Reference (slow-path) digest, used for verification and to cross-check the hot loop. */
export function powDigest(seed: Uint8Array, nonce: number): Bytes {
  if (!isValidNonce(nonce)) throw new RangeError(`invalid nonce: ${nonce}`);
  return sha256(concatBytes(seed, u64be(nonce)));
}

export function leadingZeroBits(bytes: Uint8Array): number {
  let count = 0;
  for (const byte of bytes) {
    if (byte === 0) {
      count += 8;
      continue;
    }
    return count + Math.clz32(byte) - 24;
  }
  return count;
}

export function verifyPow(token: string, nonce: number, difficulty: number): boolean {
  assertDifficulty(difficulty);
  if (!isValidNonce(nonce)) return false;
  return leadingZeroBits(powDigest(powSeed(token), nonce)) >= difficulty;
}

/** Precomputed single-block hasher for a fixed seed. */
export class PowHasher {
  private readonly w = new Uint32Array(64);
  private readonly state = new Uint32Array(8);

  constructor(seed: Uint8Array) {
    if (seed.length !== SEED_BYTES) throw new RangeError('seed must be 32 bytes');
    const view = new DataView(seed.buffer, seed.byteOffset, seed.byteLength);
    for (let i = 0; i < 8; i++) this.w[i] = view.getUint32(i * 4);
    // w[8], w[9] = nonce; then padding for a 40-byte (320-bit) message.
    this.w[10] = 0x8000_0000;
    this.w[15] = 320;
  }

  /** Leading zero bits of SHA-256(seed ‖ u64be(nonce)) — identical to the reference path. */
  leadingZeros(nonce: number): number {
    this.hash(nonce);
    let count = 0;
    for (const word of this.state) {
      if (word === 0) {
        count += 32;
        continue;
      }
      return count + Math.clz32(word);
    }
    return count;
  }

  /** True if the digest for `nonce` has at least `difficulty` leading zero bits. */
  meets(nonce: number, difficulty: number): boolean {
    this.hash(nonce);
    const fullWords = difficulty >>> 5;
    for (let i = 0; i < fullWords; i++) if (this.state[i] !== 0) return false;
    const rem = difficulty & 31;
    return rem === 0 || (this.state[fullWords] as number) >>> (32 - rem) === 0;
  }

  private hash(nonce: number): void {
    this.w[8] = Math.floor(nonce / TWO_POW_32);
    this.w[9] = nonce >>> 0;
    // w[0..15] other than the nonce never change: compress() only writes w[16..63].
    this.state.set(SHA256_INITIAL_STATE);
    compress(this.state, this.w);
  }
}

export interface SolveOptions {
  readonly signal?: AbortSignal;
  /** Called after every batch with the total number of attempts so far. */
  readonly onProgress?: (attempts: number) => void;
  /** Attempts between yields to the event loop (cancellation + progress granularity). */
  readonly batchSize?: number;
  readonly startNonce?: number;
}

/** Finds a nonce; yields between batches so it can be cancelled (runs in a Web Worker in the UI). */
export async function solvePow(
  token: string,
  difficulty: number,
  options: SolveOptions = {},
): Promise<number> {
  assertDifficulty(difficulty);
  const { signal, onProgress, batchSize = 50_000, startNonce = 0 } = options;
  if (!isValidNonce(startNonce)) throw new RangeError(`invalid start nonce: ${startNonce}`);
  const hasher = new PowHasher(powSeed(token));
  let nonce = startNonce;
  for (;;) {
    signal?.throwIfAborted();
    const end = Math.min(nonce + batchSize, Number.MAX_SAFE_INTEGER);
    for (; nonce <= end; nonce++) {
      if (hasher.meets(nonce, difficulty)) return nonce;
    }
    if (nonce > Number.MAX_SAFE_INTEGER) throw new Error('nonce space exhausted');
    onProgress?.(nonce - startNonce);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  }
}
