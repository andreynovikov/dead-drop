/**
 * The server's view of keys.json, hot-reloaded: a watcher on the data directory applies changes
 * within ~0.1 s, and a poll every couple of seconds is the safety net where watching doesn't work
 * (Docker Desktop bind mounts, network filesystems, exhausted inotify watches). Revocation must
 * never depend on an event arriving. The last good key set is kept if the file becomes unparsable
 * (implementation_plan.md §1); if it can't be read at all, no key is accepted until it can.
 */
import { type FSWatcher, watch as fsWatch } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { basename, dirname } from 'node:path';
import { UPLOAD_KEY_HEADER } from '../../shared/contract.ts';
import { isNotFound } from '../lib/atomic-fs.ts';
import type { Clock } from '../lib/clock.ts';
import { errorCode, type Logger } from '../lib/logger.ts';
import { ApiError } from './errors.ts';
import {
  EMPTY_KEYS_FILE,
  hashKey,
  type KeyRecord,
  type KeysFile,
  KeysFileError,
  keyStatus,
  parseKeysFile,
  UPLOAD_KEY_PATTERN,
} from './keys.ts';

export const KEYS_POLL_MS = 2000;
/** Editors save in several steps; reload once the burst of events has been quiet this long. */
export const KEYS_SETTLE_MS = 100;

export interface KeyStoreOptions {
  readonly clock: Clock;
  readonly logger: Logger;
  /** Called after every successful load with the IDs of keys revoked with --purge. */
  readonly onPurge?: (keyIds: readonly string[]) => Promise<void>;
  /** Injectable for tests (e.g. a watcher that fails). */
  readonly watch?: typeof fsWatch;
  /** How long a burst of watch events must be quiet before a reload; KEYS_SETTLE_MS by default. */
  readonly settleMs?: number;
}

const MISSING = Symbol('missing');

export class KeyStore {
  private readonly path: string;
  private readonly options: KeyStoreOptions;
  private byHash = new Map<string, KeyRecord>();
  private byId = new Map<string, KeyRecord>();
  /** Raw content of the last file we looked at (good or bad), to skip unchanged polls. */
  private lastSeen: string | typeof MISSING | undefined;
  /** The error code while keys.json can't be read, so that state is logged once, not every poll. */
  private unreadable: string | undefined;
  private timer: NodeJS.Timeout | undefined;
  private watcher: FSWatcher | undefined;
  private settle: NodeJS.Timeout | undefined;
  private loading: Promise<void> | undefined;

  constructor(path: string, options: KeyStoreOptions) {
    this.path = path;
    this.options = options;
  }

  /**
   * Re-reads keys.json if it changed (after any load already in flight, so the caller sees the
   * latest file). Never throws: problems are logged and the previous key set stays.
   */
  async reload(): Promise<void> {
    while (this.loading) await this.loading;
    this.loading = this.load().finally(() => {
      this.loading = undefined;
    });
    return this.loading;
  }

  start(pollMs = KEYS_POLL_MS): void {
    this.stop();
    this.timer = setInterval(() => {
      if (!this.loading) void this.reload();
    }, pollMs);
    this.timer.unref();
    this.startWatcher();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    if (this.settle) clearTimeout(this.settle);
    this.settle = undefined;
    this.closeWatcher();
  }

  /** Resolves when no load (and the purge it may start) is running. */
  async idle(): Promise<void> {
    while (this.loading) await this.loading;
  }

  get(id: string): KeyRecord | undefined {
    return this.byId.get(id);
  }

  /** IDs of keys revoked with --purge (the sweeper retries their purge until nothing is left). */
  purgeKeyIds(): string[] {
    return [...this.byId.values()].filter((k) => k.purge).map((k) => k.id);
  }

  /** Uploads are enabled while at least one key is usable (decision 9: none → disabled). */
  get uploadsEnabled(): boolean {
    const now = this.options.clock.now();
    for (const record of this.byId.values()) if (keyStatus(record, now) === 'active') return true;
    return false;
  }

  /**
   * The key behind an `X-Upload-Key` header value, or the reason it can't be used.
   * Unknown and revoked keys get the same answer.
   */
  authorize(header: string | readonly string[] | undefined): KeyRecord {
    if (!this.uploadsEnabled) throw new ApiError('UPLOADS_DISABLED', 'Uploads are disabled');
    if (header === undefined || header === '') {
      throw new ApiError('KEY_REQUIRED', `An upload key is required (${UPLOAD_KEY_HEADER} header)`);
    }
    const record =
      typeof header === 'string' && UPLOAD_KEY_PATTERN.test(header)
        ? this.byHash.get(hashKey(header))
        : undefined;
    const status = record && keyStatus(record, this.options.clock.now());
    if (!record || status === 'revoked') throw new ApiError('KEY_INVALID', 'Unknown upload key');
    if (status === 'expired') throw new ApiError('KEY_EXPIRED', 'This upload key has expired');
    return record;
  }

  /**
   * Watches the directory, not the file: the CLI replaces keys.json by renaming a temp file over
   * it, which a watch on the file itself reports unreliably.
   */
  private startWatcher(): void {
    const name = basename(this.path);
    try {
      this.watcher = (this.options.watch ?? fsWatch)(
        dirname(this.path),
        { persistent: false },
        (_event, changed) => {
          // Some platforms don't report the name; then any change in the directory counts.
          if (changed === null || changed === name) this.scheduleReload();
        },
      );
      this.watcher.on('error', (err) => this.watchFailed(err));
    } catch (err) {
      this.watchFailed(err);
    }
  }

  private scheduleReload(): void {
    if (this.settle) clearTimeout(this.settle);
    this.settle = setTimeout(() => {
      this.settle = undefined;
      void this.reload();
    }, this.options.settleMs ?? KEYS_SETTLE_MS);
    this.settle.unref();
  }

  private watchFailed(err: unknown): void {
    this.options.logger.warn('keys.watch_failed', { error: errorCode(err), fallback: 'polling' });
    this.closeWatcher();
  }

  private closeWatcher(): void {
    this.watcher?.close();
    this.watcher = undefined;
  }

  private async load(): Promise<void> {
    const { logger } = this.options;
    let text: string | typeof MISSING;
    try {
      text = await readFile(this.path, 'utf8');
    } catch (err) {
      if (!isNotFound(err)) {
        // Fail closed (review L4): with the file unreadable, a revoke can't be seen, so no key is
        // trusted until it reads again. Usually the keys CLI ran as another user (EACCES).
        const error = errorCode(err);
        this.byHash = new Map();
        this.byId = new Map();
        this.lastSeen = undefined; // once readable, load it even if its content is unchanged
        if (this.unreadable !== error) {
          logger.error('keys.unreadable', { error, uploads: 'disabled' });
          this.unreadable = error;
        }
        return;
      }
      text = MISSING;
    }
    this.unreadable = undefined;
    if (text === this.lastSeen) return;
    this.lastSeen = text;

    let file: KeysFile;
    try {
      file = text === MISSING ? EMPTY_KEYS_FILE : parseKeysFile(JSON.parse(text));
    } catch (err) {
      // JSON.parse messages quote the input; ours only name fields.
      const reason = err instanceof KeysFileError ? err.message : 'not valid JSON';
      logger.error('keys.invalid', { reason, keptKeys: this.byId.size });
      return;
    }
    this.apply(file);
    const purge = file.keys.filter((k) => k.purge).map((k) => k.id);
    if (purge.length > 0 && this.options.onPurge) {
      try {
        await this.options.onPurge(purge);
      } catch (err) {
        logger.error('keys.purge_failed', { error: errorCode(err) });
      }
    }
  }

  private apply(file: KeysFile): void {
    this.byHash = new Map(file.keys.map((k) => [k.sha256, k]));
    this.byId = new Map(file.keys.map((k) => [k.id, k]));
    const now = this.options.clock.now();
    const count = { active: 0, expired: 0, revoked: 0 };
    for (const k of file.keys) count[keyStatus(k, now)]++;
    this.options.logger.info('keys.loaded', { total: file.keys.length, ...count });
  }
}
