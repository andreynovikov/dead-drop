/**
 * File store: the filesystem is the source of truth, mirrored by an in-memory index that is
 * rebuilt at startup. The rebuild doubles as crash recovery (implementation_plan.md §5).
 *
 * Publish order (M4): fsync .part → rename to .bin → atomically write .json. So:
 *  - .part or temp files at startup are abandoned uploads or writes → deleted;
 *  - .bin without .json crashed before the client got a success → deleted;
 *  - .json without .bin, unparsable, or with a .bin of the wrong size is corrupt → deleted.
 */
import { mkdir, readdir, rmdir, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { DropUsage, FileInfo } from '../../shared/contract.ts';
import { cipherSize } from '../../shared/layout.ts';
import {
  fsyncDir,
  isNotFound,
  readJsonFile,
  removeFile,
  TEMP_MARKER,
  writeFileAtomic,
} from '../lib/atomic-fs.ts';
import type { Clock } from '../lib/clock.ts';
import type { Logger } from '../lib/logger.ts';
import { mapLimit } from '../lib/pool.ts';
import { DROPS_DIR } from './instance.ts';
import {
  chargedBytes,
  type FileRecord,
  type IndexedFile,
  indexed,
  parseFileRecord,
  toFileInfo,
} from './records.ts';
import { DROP_KEY_PATTERN } from './secrets.ts';

export type RemovalReason =
  | 'partial'
  | 'temp'
  | 'orphanBin'
  | 'orphanRecord'
  | 'corrupt'
  | 'sizeMismatch'
  | 'expired'
  | 'burned'
  | 'purged'
  | 'emptyDrop';

export interface RebuildReport {
  readonly drops: number;
  readonly files: number;
  readonly bytes: number;
  readonly removed: Readonly<Record<RemovalReason, number>>;
  /** Entries we don't recognise; left untouched. */
  readonly ignored: number;
}

export interface Totals {
  readonly files: number;
  /** Bytes as the quotas count them: plaintext, each file at least MIN_FILE_CHARGE. */
  readonly bytes: number;
}

/** Files, and bytes as the quotas count them (`chargedBytes`). */
interface Usage {
  files: number;
  bytes: number;
}

export interface StoreOptions {
  readonly clock: Clock;
  readonly logger: Logger;
  readonly burnGraceMs: number;
  /**
   * Whether a key was revoked with --purge: the rebuild deletes its files instead of indexing
   * them, so a purge takes effect even when indexing everything is what keeps failing.
   */
  readonly purgedKey?: (keyId: string) => boolean;
}

export interface FilePaths {
  readonly record: string;
  readonly bin: string;
  readonly part: string;
}

const FILE_NAME = /^([A-Za-z0-9_-]{22})\.(json|bin|part)$/;
/** Drop folders the rebuild scans at once. */
const REBUILD_DROPS_AT_ONCE = 16;
/** Records a listing reads at once. */
const LIST_READS_AT_ONCE = 16;

/** Counters the rebuild's drop scans share. */
interface RebuildTally {
  readonly removed: Record<RemovalReason, number>;
  ignored: number;
}

/** A key's live files: plaintext bytes, and bytes as its live quota counts them (`chargedBytes`). */
export interface StoredOfKey {
  files: number;
  bytes: number;
  quotaBytes: number;
}

/**
 * Stored files and bytes per key, read straight from the records without touching anything:
 * for `keys list` and `keys revoke`, which run beside the server (the only writer of drops/).
 */
export async function scanKeyUsage(
  dataDir: string,
  now: number,
): Promise<Map<string, StoredOfKey>> {
  const usage = new Map<string, StoredOfKey>();
  const dropsDir = join(dataDir, DROPS_DIR);
  let drops: string[];
  try {
    drops = await readdir(dropsDir);
  } catch (err) {
    if (isNotFound(err)) return usage;
    throw err;
  }
  for (const dropKey of drops) {
    if (!DROP_KEY_PATTERN.test(dropKey)) continue;
    let names: string[];
    try {
      names = await readdir(join(dropsDir, dropKey));
    } catch {
      continue; // removed meanwhile, or not a directory
    }
    for (const name of names) {
      const match = FILE_NAME.exec(name);
      if (match?.[2] !== 'json') continue;
      let record: FileRecord | null = null;
      try {
        record = parseFileRecord(await readJsonFile(join(dropsDir, dropKey, name)), match[1] ?? '');
      } catch {
        record = null;
      }
      if (!record || record.expiresAt <= now) continue;
      const entry = usage.get(record.keyId) ?? { files: 0, bytes: 0, quotaBytes: 0 };
      entry.files++;
      entry.bytes += record.size;
      entry.quotaBytes += chargedBytes(record.size);
      usage.set(record.keyId, entry);
    }
  }
  return usage;
}

export class Store {
  readonly dropsDir: string;
  private readonly options: StoreOptions;
  private readonly drops = new Map<string, Map<string, IndexedFile>>();
  private readonly dropUsage = new Map<string, Usage>();
  private readonly keyUsage = new Map<string, Usage>();
  private total: Usage = { files: 0, bytes: 0 };
  /** Tail of the queue of claim/delete operations per file (see `exclusive`). */
  private readonly queues = new Map<string, Promise<unknown>>();

  private constructor(dataDir: string, options: StoreOptions) {
    this.dropsDir = join(dataDir, DROPS_DIR);
    this.options = options;
  }

  static async open(
    dataDir: string,
    options: StoreOptions,
  ): Promise<{ store: Store; report: RebuildReport }> {
    const store = new Store(dataDir, options);
    const report = await store.rebuild();
    return { store, report };
  }

  paths(dropKey: string, fileId: string): FilePaths {
    const dir = join(this.dropsDir, dropKey);
    return {
      record: join(dir, `${fileId}.json`),
      bin: join(dir, `${fileId}.bin`),
      part: join(dir, `${fileId}.part`),
    };
  }

  /**
   * Whether a file can still be listed and downloaded: not expired, and not a burn file whose
   * grace period after the claim has run out. The sweeper deletes the rest within a minute.
   */
  isAvailable(record: IndexedFile, now: number): boolean {
    if (record.expiresAt <= now) return false;
    return record.claimedAt === null || record.claimedAt + this.options.burnGraceMs > now;
  }

  /**
   * Visible files of a drop (unavailable ones are hidden even before the sweeper runs), with the
   * meta read from their records. A file deleted while its record is being read is left out.
   */
  async listFiles(dropKey: string): Promise<FileInfo[]> {
    const listed = await mapLimit(this.visible(dropKey), LIST_READS_AT_ONCE, async (file) => {
      const stored = await this.readRecord(dropKey, file.id);
      return stored && toFileInfo({ ...file, meta: stored.meta });
    });
    return listed.filter((file) => file !== undefined);
  }

  usage(dropKey: string): DropUsage {
    const files = this.visible(dropKey);
    return { files: files.length, bytes: files.reduce((sum, f) => sum + f.size, 0) };
  }

  private visible(dropKey: string): IndexedFile[] {
    const now = this.options.clock.now();
    const files = [...(this.drops.get(dropKey)?.values() ?? [])].filter((r) =>
      this.isAvailable(r, now),
    );
    return files.sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));
  }

  /** A file's record as stored; undefined once it's deleted. */
  private async readRecord(dropKey: string, fileId: string): Promise<FileRecord | undefined> {
    const value = await readJsonFile(this.paths(dropKey, fileId).record);
    if (value === null) return undefined; // deleted meanwhile
    const record = parseFileRecord(value, fileId);
    if (!record) throw new Error('invalid file record');
    return record;
  }

  /** Indexed usage of a drop including not-yet-swept expired files (quota accounting). */
  dropQuotaUsage(dropKey: string): Readonly<Usage> {
    return this.dropUsage.get(dropKey) ?? { files: 0, bytes: 0 };
  }

  keyQuotaUsage(keyId: string): Readonly<Usage> {
    return this.keyUsage.get(keyId) ?? { files: 0, bytes: 0 };
  }

  totals(): Totals {
    return { ...this.total };
  }

  getRecord(dropKey: string, fileId: string): IndexedFile | undefined {
    return this.drops.get(dropKey)?.get(fileId);
  }

  /** Index bookkeeping only; callers own the files on disk. The index keeps no meta. */
  addRecord(dropKey: string, record: IndexedFile): void {
    let files = this.drops.get(dropKey);
    if (!files) {
      files = new Map();
      this.drops.set(dropKey, files);
    }
    if (files.has(record.id)) throw new Error('duplicate file id');
    files.set(record.id, indexed(record));
    this.adjust(dropKey, record, +1);
  }

  /** Every indexed file of a drop, available or not. */
  recordsOf(dropKey: string): IndexedFile[] {
    return [...(this.drops.get(dropKey)?.values() ?? [])];
  }

  /** A snapshot of every indexed file (for the sweeper). */
  allRecords(): { readonly dropKey: string; readonly record: IndexedFile }[] {
    const all: { dropKey: string; record: IndexedFile }[] = [];
    for (const [dropKey, files] of this.drops) {
      for (const record of files.values()) all.push({ dropKey, record });
    }
    return all;
  }

  /** Every indexed file uploaded with `keyId`. */
  filesOfKey(keyId: string): { readonly dropKey: string; readonly record: IndexedFile }[] {
    const found: { dropKey: string; record: IndexedFile }[] = [];
    for (const [dropKey, files] of this.drops) {
      for (const record of files.values())
        if (record.keyId === keyId) found.push({ dropKey, record });
    }
    return found;
  }

  /**
   * Removes a published file from the index and the disk. The record goes first: a crash in
   * between leaves an orphan .bin, which the next rebuild deletes. Then the folder is synced, or a
   * power cut could bring the file back (review I3). Empty drop folders are left to the sweeper
   * and the rebuild, so this never races an upload creating a file in the same drop.
   */
  deleteFile(dropKey: string, fileId: string): Promise<IndexedFile | undefined> {
    return this.exclusive(dropKey, fileId, async () => {
      const record = this.removeRecord(dropKey, fileId);
      if (!record) return undefined;
      const { record: recordPath, bin } = this.paths(dropKey, fileId);
      await removeFile(recordPath);
      await removeFile(bin);
      // The sweeper may have removed the emptied folder already: then there's nothing to sync.
      await fsyncDir(dirname(recordPath)).catch((err: unknown) => {
        if (!isNotFound(err)) throw err;
      });
      return record;
    });
  }

  /**
   * Marks a burn file as downloaded (persisted, so the deadline survives a restart). Idempotent:
   * a file claimed already keeps its first claim time. Undefined if the file is gone.
   */
  claim(dropKey: string, fileId: string, now: number): Promise<IndexedFile | undefined> {
    return this.exclusive(dropKey, fileId, async () => {
      const record = this.getRecord(dropKey, fileId);
      if (!record?.burn || record.claimedAt !== null) return record;
      const stored = await this.readRecord(dropKey, fileId); // for its meta
      if (!stored) return undefined;
      const claimed: FileRecord = { ...stored, claimedAt: now };
      await writeFileAtomic(this.paths(dropKey, fileId).record, JSON.stringify(claimed));
      const entry = indexed(claimed);
      this.drops.get(dropKey)?.set(fileId, entry); // same size: usage is unchanged
      return entry;
    });
  }

  /**
   * Removes drop folders that hold no files. `busy` says whether an upload is about to create a
   * file in that drop; such folders are left alone (and an upload that loses the race anyway
   * recreates its folder). Unknown leftovers make rmdir fail, which keeps the folder.
   */
  async removeEmptyDrops(busy: (dropKey: string) => boolean): Promise<number> {
    let removed = 0;
    let names: string[];
    try {
      names = await readdir(this.dropsDir);
    } catch (err) {
      if (isNotFound(err)) return 0;
      throw err;
    }
    for (const dropKey of names) {
      if (!DROP_KEY_PATTERN.test(dropKey) || this.drops.has(dropKey) || busy(dropKey)) continue;
      try {
        await rmdir(join(this.dropsDir, dropKey));
        removed++;
      } catch {
        // not empty, not a directory, or gone already
      }
    }
    return removed;
  }

  /**
   * Deletes every file of a key revoked with --purge. Purged keys stay purged, and every sweep and
   * keys.json load calls this for each of them, so a key with no file left costs no scan (review L16).
   */
  async purgeKey(keyId: string): Promise<{ readonly files: number; readonly bytes: number }> {
    let files = 0;
    let bytes = 0;
    if (this.keyQuotaUsage(keyId).files === 0) return { files, bytes };
    for (const { dropKey, record } of this.filesOfKey(keyId)) {
      if (await this.deleteFile(dropKey, record.id)) {
        files++;
        bytes += record.size;
      }
    }
    return { files, bytes };
  }

  removeRecord(dropKey: string, fileId: string): IndexedFile | undefined {
    const files = this.drops.get(dropKey);
    const record = files?.get(fileId);
    if (!files || !record) return undefined;
    files.delete(fileId);
    if (files.size === 0) this.drops.delete(dropKey);
    this.adjust(dropKey, record, -1);
    return record;
  }

  /**
   * Runs claim and delete operations on one file one after another, so a claim's record write
   * can't resurrect a file that a delete just removed.
   */
  private async exclusive<T>(dropKey: string, fileId: string, run: () => Promise<T>): Promise<T> {
    const id = `${dropKey}/${fileId}`;
    const previous = this.queues.get(id) ?? Promise.resolve();
    const result = previous.then(run);
    const tail = result.catch(() => undefined);
    this.queues.set(id, tail);
    try {
      return await result;
    } finally {
      if (this.queues.get(id) === tail) this.queues.delete(id);
    }
  }

  private adjust(dropKey: string, record: IndexedFile, sign: 1 | -1): void {
    const charged = chargedBytes(record.size);
    const bump = (map: Map<string, Usage>, key: string): void => {
      const usage = map.get(key) ?? { files: 0, bytes: 0 };
      usage.files += sign;
      usage.bytes += sign * charged;
      if (usage.files === 0) map.delete(key);
      else map.set(key, usage);
    };
    bump(this.dropUsage, dropKey);
    bump(this.keyUsage, record.keyId);
    this.total.files += sign;
    this.total.bytes += sign * charged;
  }

  private async rebuild(): Promise<RebuildReport> {
    const { logger } = this.options;
    const tally: RebuildTally = {
      removed: {
        partial: 0,
        temp: 0,
        orphanBin: 0,
        orphanRecord: 0,
        corrupt: 0,
        sizeMismatch: 0,
        expired: 0,
        burned: 0,
        purged: 0,
        emptyDrop: 0,
      },
      ignored: 0,
    };

    await mkdir(this.dropsDir, { recursive: true, mode: 0o700 });
    const drops: string[] = [];
    for (const entry of await readdir(this.dropsDir, { withFileTypes: true })) {
      if (entry.isDirectory() && DROP_KEY_PATTERN.test(entry.name)) drops.push(entry.name);
      else tally.ignored++;
    }
    await mapLimit(drops, REBUILD_DROPS_AT_ONCE, (dropKey) => this.rebuildDrop(dropKey, tally));

    const { removed, ignored } = tally;
    const report: RebuildReport = {
      drops: this.drops.size,
      files: this.total.files,
      bytes: this.total.bytes,
      removed,
      ignored,
    };
    logger.info('store.rebuilt', {
      drops: report.drops,
      files: report.files,
      bytes: report.bytes,
      ignored,
      ...removed,
    });
    return report;
  }

  /** Indexes one drop folder, deleting what a crash, expiry or purge left behind. */
  private async rebuildDrop(dropKey: string, tally: RebuildTally): Promise<void> {
    const { clock, burnGraceMs, purgedKey } = this.options;
    const { removed } = tally;
    const now = clock.now();
    const dir = join(this.dropsDir, dropKey);
    const records = new Set<string>();
    const bins = new Set<string>();

    for (const name of await readdir(dir)) {
      const path = join(dir, name);
      if (name.includes(TEMP_MARKER)) {
        await removeFile(path);
        removed.temp++;
        continue;
      }
      const match = FILE_NAME.exec(name);
      if (!match) {
        tally.ignored++;
        continue;
      }
      const [, id = '', ext] = match;
      if (ext === 'part') {
        await removeFile(path);
        removed.partial++;
      } else if (ext === 'json') {
        records.add(id);
      } else {
        bins.add(id);
      }
    }

    for (const id of records) {
      const { record: recordPath, bin: binPath } = this.paths(dropKey, id);
      const drop = async (reason: RemovalReason): Promise<void> => {
        await removeFile(recordPath);
        await removeFile(binPath);
        removed[reason]++;
      };
      let record: FileRecord | null = null;
      try {
        record = parseFileRecord(await readJsonFile(recordPath), id);
      } catch {
        record = null;
      }
      bins.delete(id);
      if (record === null) {
        await drop('corrupt');
        continue;
      }
      let binSize: number;
      try {
        binSize = (await stat(binPath)).size;
      } catch {
        await removeFile(recordPath);
        removed.orphanRecord++;
        continue;
      }
      if (binSize !== cipherSize(record.size)) await drop('sizeMismatch');
      else if (record.expiresAt <= now) await drop('expired');
      else if (record.claimedAt !== null && record.claimedAt + burnGraceMs <= now)
        await drop('burned');
      else if (purgedKey?.(record.keyId)) await drop('purged');
      else this.addRecord(dropKey, record);
    }

    for (const id of bins) {
      await removeFile(this.paths(dropKey, id).bin);
      removed.orphanBin++;
    }

    if ((await readdir(dir)).length === 0) {
      await rmdir(dir);
      removed.emptyDrop++;
    }
  }
}
