/** Wires the domain services together. Everything the HTTP layer needs hangs off `Services`. */
import { statfs } from 'node:fs/promises';
import { join } from 'node:path';
import type { Config } from '../config.ts';
import type { Clock } from '../lib/clock.ts';
import { LogTally } from '../lib/log-tally.ts';
import type { Logger } from '../lib/logger.ts';
import { CoverPasses } from './cover-pass.ts';
import { FileService } from './files.ts';
import { type Instance, loadOrCreateInstance } from './instance.ts';
import { KEYS_POLL_MS, KeyStore } from './key-store.ts';
import { KeyUsage, USAGE_FLUSH_MS } from './key-usage.ts';
import { KEYS_FILE } from './keys.ts';
import { PowService, PowSurge } from './pow.ts';
import { LayeredLimiter } from './rate-limit.ts';
import { ServerSecrets } from './secrets.ts';
import { Store } from './store.ts';
import { SWEEP_INTERVAL_MS, Sweeper } from './sweeper.ts';
import { TicketService } from './tickets.ts';
import { type StatDisk, UploadService } from './uploads.ts';

/** Challenges are cheap to hand out but each lets a client attempt one session. */
const POW_ISSUES_PER_SESSION = 4;
/** The UI checks a key when the field loses focus; that shouldn't hit the session budget. */
const KEY_CHECKS_PER_SESSION = 4;
/** Refusals by the rate limits are logged as one line per bucket and interval, with a count. */
export const RATE_LOG_MS = 60_000;

/** Refusals that need the operator: the disk floor or a global cap is reached. */
const SERVER_FULL_CODES: ReadonlySet<string> = new Set(['DISK_LOW', 'QUOTA_GLOBAL']);

export interface Services {
  readonly config: Config;
  readonly logger: Logger;
  readonly clock: Clock;
  readonly version: string;
  readonly instance: Instance;
  readonly secrets: ServerSecrets;
  readonly store: Store;
  readonly keys: KeyStore;
  readonly keyUsage: KeyUsage;
  readonly uploads: UploadService;
  readonly files: FileService;
  readonly sweeper: Sweeper;
  readonly pow: PowService;
  readonly tickets: TicketService;
  /** The cover cookie's tokens (M13); issued only with DD_COVER=on. */
  readonly coverPasses: CoverPasses;
  readonly limiters: {
    readonly session: LayeredLimiter;
    readonly pow: LayeredLimiter;
    readonly keyCheck: LayeredLimiter;
    readonly uploads: LayeredLimiter;
  };
  /** Counts refusals by bucket; logged as `rate.limited` once a minute. */
  readonly rateLog: LogTally;
  /**
   * Counts every other refused API request by error code; logged as `request.refused` once a
   * minute, as a warning for the codes that mean the server itself is full (review M8).
   */
  readonly refusalLog: LogTally;
  /**
   * Stops background timers, waits for a sweep or key reload in progress, and flushes key usage
   * and the refusal counts. Call after the HTTP server has closed.
   */
  close(): Promise<void>;
}

export interface ServiceOptions {
  readonly config: Config;
  readonly logger: Logger;
  readonly clock: Clock;
  readonly version: string;
  /** Overrides for tests; production uses the defaults. */
  readonly keysPollMs?: number;
  readonly usageFlushMs?: number;
  readonly statDisk?: StatDisk;
  readonly diskRecheckBytes?: number;
  readonly sweepIntervalMs?: number;
  readonly rateLogMs?: number;
}

/** Free and total bytes and inodes of the filesystem holding `path`. */
export const statDisk: StatDisk = async (path) => {
  const s = await statfs(path);
  return {
    free: s.bavail * s.bsize,
    total: s.blocks * s.bsize,
    freeFiles: s.ffree,
    totalFiles: s.files,
  };
};

export async function createServices(options: ServiceOptions): Promise<Services> {
  const { config, logger, clock } = options;
  const instance = await loadOrCreateInstance(config.dataDir, {
    kdfIterations: config.kdfIterations,
    clock,
    logger,
  });
  const secrets = new ServerSecrets(instance.serverSecret);
  let started = false;
  const keys = new KeyStore(join(config.dataDir, KEYS_FILE), {
    clock,
    logger,
    onPurge: async (keyIds) => {
      if (!started) return; // the rebuild below deletes their files
      for (const keyId of keyIds) {
        const aborted = await uploads.abortKey(keyId);
        const { files, bytes } = await store.purgeKey(keyId);
        if (files > 0 || aborted > 0) logger.info('keys.purged', { keyId, files, bytes, aborted });
      }
    },
  });
  // Keys first: the rebuild deletes the files of keys revoked with --purge instead of loading them.
  await keys.reload();
  const purged = new Set(keys.purgeKeyIds());
  const { store } = await Store.open(config.dataDir, {
    clock,
    logger,
    burnGraceMs: config.burnGraceMs,
    purgedKey: (keyId) => purged.has(keyId),
  });
  const keyUsage = await KeyUsage.load(config.dataDir, { clock, logger });
  const uploads = new UploadService({
    config,
    clock,
    logger,
    store,
    keys,
    keyUsage,
    statDisk: options.statDisk ?? statDisk,
    diskRecheckBytes: options.diskRecheckBytes,
  });
  const files = new FileService({ store, clock, logger, burnGraceMs: config.burnGraceMs });
  const sweeper = new Sweeper({ store, uploads, keys, clock, logger });
  started = true;
  keys.start(options.keysPollMs ?? KEYS_POLL_MS);
  const flushTimer = setInterval(
    () => void keyUsage.flush(),
    options.usageFlushMs ?? USAGE_FLUSH_MS,
  );
  flushTimer.unref();
  const rateLog = new LogTally(logger, 'rate.limited', 'bucket');
  const refusalLog = new LogTally(logger, 'request.refused', 'code', (code) =>
    SERVER_FULL_CODES.has(code) ? 'warn' : 'info',
  );
  const flushTallies = (): void => {
    rateLog.flush();
    refusalLog.flush();
  };
  const rateLogTimer = setInterval(flushTallies, options.rateLogMs ?? RATE_LOG_MS);
  rateLogTimer.unref();
  sweeper.start(options.sweepIntervalMs ?? SWEEP_INTERVAL_MS);

  const perHour = config.rates.sessionsPerIpHour;
  return {
    config,
    logger,
    clock,
    version: options.version,
    instance,
    secrets,
    store,
    keys,
    keyUsage,
    uploads,
    files,
    sweeper,
    pow: new PowService(
      secrets.powKey,
      config.powDifficulty,
      clock,
      new PowSurge(config.rates.emptyOpensPerHour, clock, logger),
    ),
    tickets: new TicketService(secrets.ticketKey, config.ticketTtlMs, clock),
    coverPasses: new CoverPasses(secrets.coverKey, config.ticketTtlMs, clock),
    limiters: {
      session: new LayeredLimiter(perHour, clock),
      pow: new LayeredLimiter(perHour * POW_ISSUES_PER_SESSION, clock),
      keyCheck: new LayeredLimiter(perHour * KEY_CHECKS_PER_SESSION, clock),
      uploads: new LayeredLimiter(config.rates.uploadsPerIpHour, clock),
    },
    rateLog,
    refusalLog,
    close: async () => {
      keys.stop();
      sweeper.stop();
      clearInterval(flushTimer);
      clearInterval(rateLogTimer);
      flushTallies();
      await Promise.all([keys.idle(), sweeper.idle()]);
      await keyUsage.flush();
    },
  };
}
