/**
 * Per-key upload volume in `<data>/key-usage.json` (server-owned): lifetime total, hourly buckets
 * for the rolling 24 h quota, and the last day the key was used (a date, not a time, on purpose).
 * Kept in memory and flushed at most every minute, so a crash loses at most a minute of counts.
 */
import { join } from 'node:path';
import { readJsonFile, writeFileAtomic } from '../lib/atomic-fs.ts';
import type { Clock } from '../lib/clock.ts';
import type { Logger } from '../lib/logger.ts';
import { KEY_ID_PATTERN } from './records.ts';

export const KEY_USAGE_FILE = 'key-usage.json';
export const USAGE_FLUSH_MS = 60_000;
const HOUR_MS = 3_600_000;
/** The daily quota counts the current hour and the 23 before it. */
const WINDOW_HOURS = 24;

export interface KeyUsageStats {
  readonly totalBytes: number;
  readonly dailyBytes: number;
  /** UTC date (YYYY-MM-DD) of the last upload, or null. */
  readonly lastUsedDay: string | null;
}

interface Entry {
  totalBytes: number;
  /** hour start (epoch ms) → bytes */
  hourly: Map<number, number>;
  lastUsedDay: string | null;
}

const hourOf = (ms: number): number => Math.floor(ms / HOUR_MS) * HOUR_MS;
const dayOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
const isCount = (v: unknown): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

function windowStart(now: number): number {
  return hourOf(now) - (WINDOW_HOURS - 1) * HOUR_MS;
}

function dailyOf(entry: Entry | undefined, now: number): number {
  if (!entry) return 0;
  const from = windowStart(now);
  let sum = 0;
  for (const [hour, bytes] of entry.hourly) if (hour >= from) sum += bytes;
  return sum;
}

/** Parses the file; throws on anything malformed. */
export function parseKeyUsageFile(value: unknown): Map<string, Entry> {
  const fail = (): never => {
    throw new TypeError('key-usage.json does not match the expected shape');
  };
  if (typeof value !== 'object' || value === null) return fail();
  const top = value as Record<string, unknown>;
  if (top.version !== 1 || typeof top.keys !== 'object' || top.keys === null) return fail();
  const entries = new Map<string, Entry>();
  for (const [keyId, raw] of Object.entries(top.keys as Record<string, unknown>)) {
    if (!KEY_ID_PATTERN.test(keyId) || typeof raw !== 'object' || raw === null) return fail();
    const o = raw as Record<string, unknown>;
    if (!isCount(o.totalBytes) || !Array.isArray(o.hourly24h)) return fail();
    if (
      o.lastUsedDay !== null &&
      (typeof o.lastUsedDay !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(o.lastUsedDay))
    ) {
      return fail();
    }
    const hourly = new Map<number, number>();
    for (const pair of o.hourly24h as unknown[]) {
      if (!Array.isArray(pair) || pair.length !== 2 || !isCount(pair[0]) || !isCount(pair[1])) {
        return fail();
      }
      hourly.set(pair[0], pair[1]);
    }
    entries.set(keyId, {
      totalBytes: o.totalBytes,
      hourly,
      lastUsedDay: o.lastUsedDay as string | null,
    });
  }
  return entries;
}

/** Read-only view for `keys list`; a missing or broken file reads as "no usage". */
export async function readKeyUsageStats(
  dataDir: string,
  now: number,
): Promise<Map<string, KeyUsageStats>> {
  let entries: Map<string, Entry>;
  try {
    entries = parseKeyUsageFile(
      (await readJsonFile(join(dataDir, KEY_USAGE_FILE))) ?? { version: 1, keys: {} },
    );
  } catch {
    entries = new Map();
  }
  return new Map(
    [...entries].map(([id, e]) => [
      id,
      { totalBytes: e.totalBytes, dailyBytes: dailyOf(e, now), lastUsedDay: e.lastUsedDay },
    ]),
  );
}

export class KeyUsage {
  private readonly path: string;
  private readonly clock: Clock;
  private readonly logger: Logger;
  private readonly entries: Map<string, Entry>;
  private dirty = false;
  private flushing: Promise<void> = Promise.resolve();

  private constructor(path: string, clock: Clock, logger: Logger, entries: Map<string, Entry>) {
    this.path = path;
    this.clock = clock;
    this.logger = logger;
    this.entries = entries;
  }

  static async load(
    dataDir: string,
    options: { readonly clock: Clock; readonly logger: Logger },
  ): Promise<KeyUsage> {
    const path = join(dataDir, KEY_USAGE_FILE);
    let entries = new Map<string, Entry>();
    try {
      const json = await readJsonFile(path);
      if (json !== null) entries = parseKeyUsageFile(json);
    } catch {
      // Losing usage stats only loosens the daily quota for a day; don't block startup on it.
      options.logger.error('key_usage.invalid', { action: 'starting from zero' });
    }
    return new KeyUsage(path, options.clock, options.logger, entries);
  }

  add(keyId: string, bytes: number): void {
    if (!isCount(bytes) || bytes === 0) return;
    const now = this.clock.now();
    let entry = this.entries.get(keyId);
    if (!entry) {
      entry = { totalBytes: 0, hourly: new Map(), lastUsedDay: null };
      this.entries.set(keyId, entry);
    }
    const hour = hourOf(now);
    entry.totalBytes += bytes;
    entry.hourly.set(hour, (entry.hourly.get(hour) ?? 0) + bytes);
    entry.lastUsedDay = dayOf(now);
    this.dirty = true;
  }

  dailyBytes(keyId: string): number {
    return dailyOf(this.entries.get(keyId), this.clock.now());
  }

  stats(keyId: string): KeyUsageStats {
    const entry = this.entries.get(keyId);
    return {
      totalBytes: entry?.totalBytes ?? 0,
      dailyBytes: dailyOf(entry, this.clock.now()),
      lastUsedDay: entry?.lastUsedDay ?? null,
    };
  }

  /** Writes the file if anything changed since the last flush. Flushes never overlap. */
  flush(): Promise<void> {
    this.flushing = this.flushing.then(() => this.write());
    return this.flushing;
  }

  private async write(): Promise<void> {
    if (!this.dirty) return;
    this.dirty = false;
    const from = windowStart(this.clock.now());
    const keys: Record<string, unknown> = {};
    for (const [id, entry] of this.entries) {
      for (const hour of entry.hourly.keys()) if (hour < from) entry.hourly.delete(hour);
      keys[id] = {
        totalBytes: entry.totalBytes,
        hourly24h: [...entry.hourly].sort((a, b) => a[0] - b[0]),
        lastUsedDay: entry.lastUsedDay,
      };
    }
    try {
      await writeFileAtomic(this.path, `${JSON.stringify({ version: 1, keys }, null, 2)}\n`);
    } catch (err) {
      this.dirty = true;
      this.logger.error('key_usage.flush_failed', {
        error: err instanceof Error ? err.name : 'unknown',
      });
    }
  }
}
