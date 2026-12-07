/**
 * Proof-of-work challenges for opening a drop (construction in shared/contract.ts).
 * Challenges are stateless signed tokens; only *spent* ones are remembered (until they expire),
 * so each solution works exactly once.
 */
import { createHash, randomBytes } from 'node:crypto';
import type { PowChallenge } from '../../shared/contract.ts';
import { base64urlEncode } from '../../shared/encoding.ts';
import type { Clock } from '../lib/clock.ts';
import { ApiError } from './errors.ts';
import { openToken, signToken } from './secrets.ts';

export const POW_TOKEN_PREFIX = 'p1';
export const POW_TTL_MS = 2 * 60_000;
const PRUNE_INTERVAL_MS = 30_000;

interface PowPayload {
  readonly id: string;
  readonly d: number;
  readonly e: number;
}

function isPayload(value: unknown): value is PowPayload {
  if (typeof value !== 'object' || value === null) return false;
  const o = value as Record<string, unknown>;
  return (
    typeof o.id === 'string' &&
    o.id.length > 0 &&
    typeof o.d === 'number' &&
    Number.isInteger(o.d) &&
    typeof o.e === 'number' &&
    Number.isSafeInteger(o.e)
  );
}

/** SHA-256(SHA-256(token) ‖ u64be(nonce)) — must match web/src/core/pow.ts. */
export function powDigest(token: string, nonce: number): Buffer {
  const seed = createHash('sha256').update(token, 'utf8').digest();
  const n = Buffer.alloc(8);
  n.writeBigUInt64BE(BigInt(nonce));
  return createHash('sha256').update(seed).update(n).digest();
}

export function leadingZeroBits(bytes: Uint8Array): number {
  let count = 0;
  for (const byte of bytes) {
    if (byte !== 0) return count + Math.clz32(byte) - 24;
    count += 8;
  }
  return count;
}

export class PowService {
  private readonly key: Uint8Array;
  private readonly difficulty: number;
  private readonly clock: Clock;
  private readonly spent = new Map<string, number>();
  private lastPrune = 0;

  constructor(key: Uint8Array, difficulty: number, clock: Clock) {
    this.key = key;
    this.difficulty = difficulty;
    this.clock = clock;
  }

  issue(): PowChallenge {
    const expiresAt = this.clock.now() + POW_TTL_MS;
    const payload: PowPayload = {
      id: base64urlEncode(randomBytes(16)),
      d: this.difficulty,
      e: expiresAt,
    };
    return {
      token: signToken(POW_TOKEN_PREFIX, this.key, payload),
      difficulty: this.difficulty,
      expiresAt,
    };
  }

  /** Throws POW_INVALID unless this is a fresh, unused, sufficiently hard solution. */
  verify(token: string, nonce: number): void {
    const payload = openToken(POW_TOKEN_PREFIX, this.key, token);
    if (!isPayload(payload)) throw new ApiError('POW_INVALID', 'Unknown or forged challenge');
    const now = this.clock.now();
    if (payload.e <= now) throw new ApiError('POW_INVALID', 'Challenge expired');
    if (payload.d < this.difficulty) throw new ApiError('POW_INVALID', 'Challenge is too easy');
    if (!Number.isSafeInteger(nonce) || nonce < 0)
      throw new ApiError('POW_INVALID', 'Invalid nonce');
    this.prune(now);
    if (this.spent.has(payload.id)) throw new ApiError('POW_INVALID', 'Challenge already used');
    if (leadingZeroBits(powDigest(token, nonce)) < payload.d) {
      throw new ApiError('POW_INVALID', 'Insufficient proof of work');
    }
    this.spent.set(payload.id, payload.e);
  }

  /** Number of remembered spent challenges (for tests and diagnostics). */
  get spentCount(): number {
    return this.spent.size;
  }

  private prune(now: number): void {
    if (now - this.lastPrune < PRUNE_INTERVAL_MS) return;
    this.lastPrune = now;
    for (const [id, expiresAt] of this.spent) if (expiresAt <= now) this.spent.delete(id);
  }
}
