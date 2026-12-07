/**
 * In-memory token buckets, one per key (client IP or IPv6 /64). Capacity = the hourly limit, refilled
 * continuously, so a client gets at most `perHour` actions in any burst and `perHour` per hour
 * sustained. Nothing is persisted (privacy rule); a restart resets all buckets.
 */
import type { Clock } from '../lib/clock.ts';

export type TakeResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly retryAfterSeconds: number };

interface Bucket {
  tokens: number;
  at: number;
}

const HOUR_MS = 3_600_000;

export class RateLimiter {
  private readonly capacity: number;
  private readonly perMs: number;
  private readonly clock: Clock;
  private readonly maxKeys: number;
  private readonly buckets = new Map<string, Bucket>();

  constructor(perHour: number, clock: Clock, maxKeys = 100_000) {
    if (!(perHour > 0)) throw new RangeError('perHour must be positive');
    this.capacity = perHour;
    this.perMs = perHour / HOUR_MS;
    this.clock = clock;
    this.maxKeys = maxKeys;
  }

  take(key: string): TakeResult {
    const now = this.clock.now();
    const bucket = this.buckets.get(key);
    const tokens = bucket ? this.refilled(bucket, now) : this.capacity;
    if (tokens >= 1) {
      this.buckets.delete(key); // re-insert so Map order tracks recency
      this.buckets.set(key, { tokens: tokens - 1, at: now });
      if (this.buckets.size > this.maxKeys) this.evict(now);
      return { ok: true };
    }
    return {
      ok: false,
      retryAfterSeconds: Math.max(1, Math.ceil((1 - tokens) / this.perMs / 1000)),
    };
  }

  get size(): number {
    return this.buckets.size;
  }

  private refilled(bucket: Bucket, now: number): number {
    return Math.min(this.capacity, bucket.tokens + Math.max(0, now - bucket.at) * this.perMs);
  }

  /** Drops full buckets first (indistinguishable from absent ones), then the least recently used. */
  private evict(now: number): void {
    for (const [key, bucket] of this.buckets) {
      if (this.refilled(bucket, now) >= this.capacity) this.buckets.delete(key);
    }
    for (const key of this.buckets.keys()) {
      if (this.buckets.size <= this.maxKeys) break;
      this.buckets.delete(key);
    }
  }
}
