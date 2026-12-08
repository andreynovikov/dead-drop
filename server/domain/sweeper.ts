/**
 * The sweeper (implementation_plan.md §5), every 60 s: deletes expired files and burn files past
 * their grace period, aborts idle uploads, retries purges of keys revoked with --purge, and
 * removes empty drop folders. Listing and downloads already treat expired and burned files as
 * gone, so the sweeper only has to free the space; its timing never decides what users see.
 */
import type { Clock } from '../lib/clock.ts';
import { errorCode, type Logger } from '../lib/logger.ts';
import type { KeyStore } from './key-store.ts';
import type { Store } from './store.ts';
import type { UploadService } from './uploads.ts';

export const SWEEP_INTERVAL_MS = 60_000;

export interface SweepReport {
  readonly expired: number;
  readonly burned: number;
  readonly purged: number;
  /** Plaintext bytes freed by the three above. */
  readonly bytes: number;
  readonly idleUploads: number;
  readonly emptyDrops: number;
}

export interface SweeperOptions {
  readonly store: Store;
  readonly uploads: UploadService;
  readonly keys: KeyStore;
  readonly clock: Clock;
  readonly logger: Logger;
}

export class Sweeper {
  private readonly options: SweeperOptions;
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<SweepReport> | undefined;

  constructor(options: SweeperOptions) {
    this.options = options;
  }

  start(intervalMs = SWEEP_INTERVAL_MS): void {
    this.stop();
    this.timer = setInterval(() => {
      this.run().catch((err: unknown) => {
        this.options.logger.error('sweep.failed', { error: errorCode(err) });
      });
    }, intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Resolves when no pass is running (one in progress is waited for, and its failure ignored). */
  async idle(): Promise<void> {
    await this.running?.catch(() => undefined);
  }

  /** One pass. A call while a pass is running waits for that pass instead of starting another. */
  run(): Promise<SweepReport> {
    this.running ??= this.sweep().finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  private async sweep(): Promise<SweepReport> {
    const { store, uploads, keys, clock, logger } = this.options;
    const now = clock.now();
    let expired = 0;
    let burned = 0;
    let purged = 0;
    let bytes = 0;

    for (const { dropKey, record } of store.allRecords()) {
      if (store.isAvailable(record, now)) continue;
      if (!(await store.deleteFile(dropKey, record.id))) continue;
      if (record.expiresAt <= now) expired++;
      else burned++;
      bytes += record.size;
    }
    // Purges normally run when keys.json is loaded; this catches any that failed half-way.
    for (const keyId of keys.purgeKeyIds()) {
      await uploads.abortKey(keyId);
      const result = await store.purgeKey(keyId);
      purged += result.files;
      bytes += result.bytes;
    }
    const idleUploads = await uploads.sweepIdle();
    const emptyDrops = await store.removeEmptyDrops((dropKey) => uploads.hasDrop(dropKey));

    const report: SweepReport = { expired, burned, purged, bytes, idleUploads, emptyDrops };
    if (expired + burned + purged + idleUploads + emptyDrops > 0) {
      logger.info('sweep.done', { ...report });
    }
    return report;
  }
}
