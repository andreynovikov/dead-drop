/**
 * Proof-of-work challenges for opening a drop (construction in shared/contract.ts).
 * Challenges are stateless signed tokens; only *spent* ones are remembered (until they expire),
 * so each solution works exactly once.
 */
import { createHash, randomBytes } from 'node:crypto';
import type { PowChallenge } from '../../shared/contract.ts';
import { base64urlEncode } from '../../shared/encoding.ts';
import { leadingZeroBits } from '../../shared/pow.ts';
import type { Clock } from '../lib/clock.ts';
import type { Logger } from '../lib/logger.ts';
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

/** Empty-drop opens are counted per minute, over this many minutes. */
const SURGE_WINDOW_MINUTES = 10;
/** The most bits a surge adds: 16 times the work. */
export const MAX_SURGE_BITS = 4;

/**
 * A global budget for sessions that open an empty drop (review M6): a guess that misses opens one,
 * and so does a new drop. While they come faster than `perHour`, measured over the last 10
 * minutes, new challenges get harder by a bit (twice the work) per doubling of the rate past the
 * budget, MAX_SURGE_BITS at most. Opening a drop that has files doesn't count, so people
 * fetching their files never raise it. Each change of level is logged as `pow.surge`.
 */
export class PowSurge {
  private readonly perHour: number;
  private readonly clock: Clock;
  private readonly logger: Logger;
  /** Minute (epoch ms / 60,000) → empty-drop opens in it. */
  private readonly opens = new Map<number, number>();
  private bits = 0;

  constructor(perHour: number, clock: Clock, logger: Logger) {
    if (!(perHour > 0)) throw new RangeError('perHour must be positive');
    this.perHour = perHour;
    this.clock = clock;
    this.logger = logger;
  }

  /** A session opened an empty drop. */
  opened(): void {
    const minute = this.prune();
    this.opens.set(minute, (this.opens.get(minute) ?? 0) + 1);
  }

  /** The bits to add to a challenge issued now. */
  extraBits(): number {
    this.prune();
    let count = 0;
    for (const n of this.opens.values()) count += n;
    const perHour = (count * 60) / SURGE_WINDOW_MINUTES;
    const bits =
      perHour <= this.perHour
        ? 0
        : Math.min(MAX_SURGE_BITS, Math.ceil(Math.log2(perHour / this.perHour)));
    if (bits !== this.bits) {
      const fields = { bits, emptyOpensPerHour: Math.round(perHour) };
      if (bits > this.bits) this.logger.warn('pow.surge', fields);
      else this.logger.info('pow.surge', fields);
      this.bits = bits;
    }
    return bits;
  }

  /** Forgets minutes that left the window; returns the current one. */
  private prune(): number {
    const minute = Math.floor(this.clock.now() / 60_000);
    for (const m of this.opens.keys()) {
      if (m <= minute - SURGE_WINDOW_MINUTES) this.opens.delete(m);
    }
    return minute;
  }
}

export class PowService {
  private readonly key: Uint8Array;
  private readonly difficulty: number;
  private readonly clock: Clock;
  private readonly surge: PowSurge | undefined;
  private readonly spent = new Map<string, number>();
  private lastPrune = 0;

  /** `difficulty` is the floor; a `surge` raises what new challenges ask for. */
  constructor(key: Uint8Array, difficulty: number, clock: Clock, surge?: PowSurge) {
    this.key = key;
    this.difficulty = difficulty;
    this.clock = clock;
    this.surge = surge;
  }

  /** What a challenge issued now asks for: the floor, plus a surge's bits. */
  currentDifficulty(): number {
    return this.difficulty + (this.surge?.extraBits() ?? 0);
  }

  issue(): PowChallenge {
    const expiresAt = this.clock.now() + POW_TTL_MS;
    const difficulty = this.currentDifficulty();
    const payload: PowPayload = {
      id: base64urlEncode(randomBytes(16)),
      d: difficulty,
      e: expiresAt,
    };
    return {
      token: signToken(POW_TOKEN_PREFIX, this.key, payload),
      difficulty,
      expiresAt,
    };
  }

  /** A session opened an empty drop: it counts against the surge budget. */
  openedEmpty(): void {
    this.surge?.opened();
  }

  /**
   * Throws POW_INVALID unless this is a fresh, unused, sufficiently hard solution. A challenge
   * holds to the difficulty it was issued with, which a surge may have raised; it stays good if
   * the surge passes before it is answered.
   */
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
