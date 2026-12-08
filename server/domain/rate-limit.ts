/**
 * In-memory token buckets, one per key (client IP or IPv6 /64). Capacity = the hourly limit, refilled
 * continuously, so a client gets at most `perHour` actions in any burst and `perHour` per hour
 * sustained. Nothing is persisted (privacy rule); a restart resets all buckets.
 *
 * The table holds at most `maxKeys` buckets. A full bucket is the same as none, so full buckets are
 * dropped when room is needed, at most once per SWEEP_MS. A bucket that isn't full is never
 * dropped: otherwise a client could reset its own spent bucket by making enough others. While the
 * table is full of such buckets, new keys share one overflow bucket (REVIEW.md M6).
 */
import type { Clock } from '../lib/clock.ts';

export type TakeResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly retryAfterSeconds: number;
      /** Refused from the shared overflow bucket: the table was full. */
      readonly overflow: boolean;
    };

interface Bucket {
  tokens: number;
  at: number;
}

const HOUR_MS = 3_600_000;
/** Full buckets are swept at most this often, and only when a new key finds the table full. */
export const SWEEP_MS = 60_000;

export class RateLimiter {
  private readonly capacity: number;
  private readonly perMs: number;
  private readonly clock: Clock;
  private readonly maxKeys: number;
  private readonly buckets = new Map<string, Bucket>();
  private readonly overflow: Bucket;
  private sweptAt = Number.NEGATIVE_INFINITY;

  constructor(perHour: number, clock: Clock, maxKeys = 100_000) {
    if (!(perHour > 0)) throw new RangeError('perHour must be positive');
    this.capacity = perHour;
    this.perMs = perHour / HOUR_MS;
    this.clock = clock;
    this.maxKeys = maxKeys;
    this.overflow = { tokens: perHour, at: clock.now() };
  }

  take(key: string): TakeResult {
    const now = this.clock.now();
    const bucket = this.buckets.get(key) ?? this.newBucket(key, now);
    const tokens = this.refilled(bucket, now);
    if (tokens >= 1) {
      bucket.tokens = tokens - 1;
      bucket.at = now;
      return { ok: true };
    }
    return this.refusal(bucket, tokens);
  }

  /**
   * What `take(key)` would answer now, without taking anything or making a bucket (it may run a
   * sweep that is due, as `take` would).
   */
  check(key: string): TakeResult {
    const now = this.clock.now();
    let bucket = this.buckets.get(key);
    if (!bucket) {
      // A new key gets a full bucket, unless the table is full of buckets that aren't.
      if (this.buckets.size >= this.maxKeys && now - this.sweptAt >= SWEEP_MS) this.sweep(now);
      if (this.buckets.size < this.maxKeys) return { ok: true };
      bucket = this.overflow;
    }
    const tokens = this.refilled(bucket, now);
    return tokens >= 1 ? { ok: true } : this.refusal(bucket, tokens);
  }

  private refusal(bucket: Bucket, tokens: number): TakeResult {
    return {
      ok: false,
      retryAfterSeconds: Math.max(1, Math.ceil((1 - tokens) / this.perMs / 1000)),
      overflow: bucket === this.overflow,
    };
  }

  /** Buckets in the table (the overflow bucket not included). */
  get size(): number {
    return this.buckets.size;
  }

  private refilled(bucket: Bucket, now: number): number {
    return Math.min(this.capacity, bucket.tokens + Math.max(0, now - bucket.at) * this.perMs);
  }

  /** A full bucket for `key`, or the shared overflow bucket if there's no room for one. */
  private newBucket(key: string, now: number): Bucket {
    if (this.buckets.size >= this.maxKeys && now - this.sweptAt >= SWEEP_MS) this.sweep(now);
    if (this.buckets.size >= this.maxKeys) return this.overflow;
    const bucket = { tokens: this.capacity, at: now };
    this.buckets.set(key, bucket);
    return bucket;
  }

  /** Drops full buckets, which are indistinguishable from absent ones. */
  private sweep(now: number): void {
    this.sweptAt = now;
    for (const [key, bucket] of this.buckets) {
      if (this.refilled(bucket, now) >= this.capacity) this.buckets.delete(key);
    }
  }
}

/** Budgets of the wider IPv6 prefixes, as multiples of the /64's: /56 and /48 (review M6). */
export const PREFIX_FACTORS: readonly number[] = [1, 4, 16];

/**
 * One budget per client over all its bucket keys (`rateLimitKeys`): an IPv6 /64 and the /56 and
 * /48 around it, each with a larger budget. A request needs room in every one, and takes from all
 * of them or none, so a refusal costs nothing.
 */
export class LayeredLimiter {
  private readonly layers: readonly RateLimiter[];

  constructor(perHour: number, clock: Clock, maxKeys?: number) {
    this.layers = PREFIX_FACTORS.map((factor) => new RateLimiter(perHour * factor, clock, maxKeys));
  }

  /** `keys`, narrowest first, as `rateLimitKeys` gives them. */
  take(keys: readonly string[]): TakeResult {
    let refused: Extract<TakeResult, { ok: false }> | undefined;
    for (const [i, key] of keys.entries()) {
      const result = this.layers[i]?.check(key) ?? { ok: true };
      if (!result.ok && (!refused || result.retryAfterSeconds > refused.retryAfterSeconds)) {
        refused = result;
      }
    }
    if (refused) return refused;
    for (const [i, key] of keys.entries()) this.layers[i]?.take(key);
    return { ok: true };
  }
}
