/**
 * Upload sessions (docs/PLAN.md §4–§6). An upload reserves its declared size against
 * every quota when it starts, receives fixed-size ciphertext chunks in any order, and is published
 * atomically on completion: fsync .part → rename to .bin → atomic .json → index.
 *
 * Sessions live in memory only: after a restart the rebuild deletes every .part, clients get
 * NOT_FOUND on their next chunk, and all reservations are gone with the process.
 *
 * Quota checks and the reservation happen in one synchronous block, so on Node's single thread two
 * concurrent uploads can't both squeeze into the last free space.
 */
import { randomBytes } from 'node:crypto';
import { type FileHandle, mkdir, open, rename, stat } from 'node:fs/promises';
import { dirname } from 'node:path';
import { type ErrorCode, type FileInfo, ID_BYTES } from '../../shared/contract.ts';
import { base64urlEncode } from '../../shared/encoding.ts';
import { chunkCount, cipherChunkOffset, cipherChunkSize, cipherSize } from '../../shared/layout.ts';
import type { Config } from '../config.ts';
import { isNotFound, removeFile, writeFileAtomic, writeFully } from '../lib/atomic-fs.ts';
import type { Clock } from '../lib/clock.ts';
import type { Logger } from '../lib/logger.ts';
import { ApiError } from './errors.ts';
import type { KeyStore } from './key-store.ts';
import type { KeyUsage } from './key-usage.ts';
import { type KeyLimits, type KeyRecord, keyLimits, keyStatus } from './keys.ts';
import { chargedBytes, type FileRecord, MIN_FILE_CHARGE, toFileInfo } from './records.ts';
import type { Store } from './store.ts';

/** Free space as seen by statfs. Injectable so tests can simulate a filling disk. */
export interface DiskSpace {
  readonly free: number;
  readonly total: number;
  /**
   * Free and total inodes. Left out, or a total of 0 (btrfs reports no inode counts), skips the
   * inode check.
   */
  readonly freeFiles?: number;
  readonly totalFiles?: number;
}
export type StatDisk = (path: string) => Promise<DiskSpace>;

/**
 * Room left on the server as a whole, what QUOTA_GLOBAL and DISK_LOW check every new upload
 * against, and what GET /status reports.
 */
export interface ServerRoom {
  readonly uploadsInProgress: number;
  /** Stored files plus uploads in progress. */
  readonly files: number;
  /** Their bytes as the quotas count them (`chargedBytes`). */
  readonly bytes: number;
  /** Free space less what uploads in progress have yet to write. */
  readonly diskFreeBytes: number;
  /** max(DD_MIN_FREE_BYTES, DD_MIN_FREE_PERCENT of the disk). */
  readonly diskFloorBytes: number;
  /** Free inodes less one for each upload in progress (its record); null without inode counts. */
  readonly diskFreeInodes: number | null;
  /** DD_MIN_FREE_PERCENT of the inodes; null without inode counts (btrfs). */
  readonly diskFloorInodes: number | null;
}

/** Why the server has no room for one more file of `size` bytes, in the order checked. */
export function roomRefusals(room: ServerRoom, limits: Config['limits'], size: number): ApiError[] {
  const refusals: ApiError[] = [];
  if (room.bytes + chargedBytes(size) > limits.maxTotalBytes) {
    refusals.push(new ApiError('QUOTA_GLOBAL', 'The server is full'));
  }
  if (room.files + 1 > limits.maxTotalFiles) {
    refusals.push(new ApiError('QUOTA_GLOBAL', 'The server holds as many files as it may'));
  }
  if (room.diskFreeBytes - diskNeed(size) < room.diskFloorBytes) {
    refusals.push(new ApiError('DISK_LOW', 'The server is low on disk space'));
  }
  // A new file needs two inodes, its .bin and its record.
  const { diskFreeInodes, diskFloorInodes } = room;
  if (diskFreeInodes !== null && diskFloorInodes !== null) {
    if (diskFreeInodes - 2 < diskFloorInodes) {
      refusals.push(new ApiError('DISK_LOW', 'The server is low on disk space'));
    }
  }
  return refusals;
}

/** Free space is re-checked after this many bytes have been written (by all uploads). */
export const DISK_RECHECK_BYTES = 64 * 1024 * 1024;
/** Each chunk may be sent this many times (first try + client retries) before we give up. */
const MAX_WRITES_PER_CHUNK = 4;
/** How long a completed upload's result is kept, to answer a `complete` whose reply was lost. */
export const COMPLETED_KEEP_MS = 10 * 60_000;

export interface UploadServiceOptions {
  readonly config: Config;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly store: Store;
  readonly keys: KeyStore;
  readonly keyUsage: KeyUsage;
  readonly statDisk: StatDisk;
  readonly diskRecheckBytes?: number;
}

export interface StartUpload {
  readonly dropKey: string;
  readonly keyId: string;
  /** Rate-limit key of the client (IP or /64); in memory only, never logged. */
  readonly client: string;
  readonly size: number;
  readonly fileSalt: string;
  readonly meta: string;
  readonly ttlSeconds: number;
  readonly burn: boolean;
  /** The client's ID for this request, the same in its retries (see CreateUploadRequest). */
  readonly requestId?: string;
}

interface Upload {
  readonly id: string;
  readonly fileId: string;
  readonly request: StartUpload;
  readonly chunkCount: number;
  readonly cipherSize: number;
  readonly partPath: string;
  readonly received: Uint8Array;
  receivedCount: number;
  /** Ciphertext bytes on disk (for the free-space reservation). */
  written: number;
  writes: number;
  /** Chunk writes in progress. */
  writing: number;
  state: 'open' | 'completing' | 'closed';
  lastActivity: number;
  /** Settles once the part file exists (a repeated start waits for it). */
  ready: Promise<void>;
}

/** A `complete` that ran or is running: a repeat of it gets the same answer. */
interface Completion {
  readonly dropKey: string;
  readonly keyId: string;
  readonly file: Promise<FileInfo>;
  /** When to forget it; Infinity while it runs. */
  until: number;
}

/** Whether two requests to start an upload are the same one (a retry). */
const sameStart = (a: StartUpload, b: StartUpload): boolean =>
  a.keyId === b.keyId &&
  a.size === b.size &&
  a.fileSalt === b.fileSalt &&
  a.meta === b.meta &&
  a.ttlSeconds === b.ttlSeconds &&
  a.burn === b.burn;

const sum = (uploads: readonly Upload[], pick: (u: Upload) => number): number =>
  uploads.reduce((total, u) => total + pick(u), 0);

/** What an upload counts for in the byte quotas. */
const charged = (u: Upload): number => chargedBytes(u.request.size);

/** Disk space a file of `size` plaintext bytes needs: its ciphertext, at least MIN_FILE_CHARGE. */
const diskNeed = (size: number): number => Math.max(cipherSize(size), MIN_FILE_CHARGE);

const newId = (): string => base64urlEncode(randomBytes(ID_BYTES));

/**
 * Creates the upload's file, and its drop folder if needed. The sweeper may remove an empty drop
 * folder between the mkdir and the open (it checks for uploads first, but rmdir is async); the
 * second attempt then recreates it.
 */
async function createPart(path: string): Promise<FileHandle> {
  for (let attempt = 1; ; attempt++) {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    try {
      return await open(path, 'wx', 0o600);
    } catch (err) {
      if (attempt >= 2 || !isNotFound(err)) throw err;
    }
  }
}

const revokedError = (): ApiError =>
  new ApiError('KEY_INVALID', 'The upload key was revoked; the upload was cancelled');

function isNoSpace(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'code' in err && err.code === 'ENOSPC';
}

/** The client stopped sending mid-chunk: cancelled, lost its connection, or the server is stopping. */
class BodyCut extends Error {
  override readonly name = 'BodyCut';
}

/**
 * `body`, except that a failure to read it surfaces as BodyCut; a failed write stays itself, and so
 * does an ApiError from the body (a malformed PNG, which the HTTP layer unwraps in cover mode).
 */
async function* fromClient(body: AsyncIterable<Uint8Array>): AsyncGenerator<Uint8Array> {
  try {
    for await (const piece of body) yield piece;
  } catch (err) {
    // Only the body's own failures land here: one thrown by the consumer (say, a failed write)
    // closes this generator through return(), which skips catch blocks.
    if (err instanceof ApiError) throw err;
    throw new BodyCut();
  }
}

export class UploadService {
  private readonly options: UploadServiceOptions;
  private readonly uploads = new Map<string, Upload>();
  private readonly perClient = new Map<string, number>();
  /** Completions by upload ID, kept for COMPLETED_KEEP_MS after they finish. */
  private readonly completions = new Map<string, Completion>();
  private bytesSinceDiskCheck = 0;

  constructor(options: UploadServiceOptions) {
    this.options = options;
  }

  /** Number of uploads in progress (for tests and diagnostics). */
  get active(): number {
    return this.uploads.size;
  }

  /** Whether an upload into this drop is in progress (its folder must not be removed). */
  hasDrop(dropKey: string): boolean {
    for (const upload of this.uploads.values()) if (upload.request.dropKey === dropKey) return true;
    return false;
  }

  async begin(
    request: StartUpload,
  ): Promise<{ readonly uploadId: string; readonly fileId: string }> {
    const { config, store } = this.options;
    const disk = await this.options.statDisk(config.dataDir);

    // ── synchronous: every check plus the reservation ──
    const earlier = this.startedBy(request);
    if (earlier) {
      // A retry whose first reply was lost: the upload that request started, not a second one.
      await earlier.ready;
      return { uploadId: earlier.id, fileId: earlier.fileId };
    }
    this.checkQuotas(request, disk);
    const fileId = newId();
    const chunks = chunkCount(request.size);
    const upload: Upload = {
      id: newId(),
      fileId,
      request,
      chunkCount: chunks,
      cipherSize: cipherSize(request.size),
      partPath: store.paths(request.dropKey, fileId).part,
      received: new Uint8Array(chunks),
      receivedCount: 0,
      written: 0,
      writes: 0,
      writing: 0,
      state: 'open',
      lastActivity: this.options.clock.now(),
      ready: Promise.resolve(),
    };
    this.uploads.set(upload.id, upload);
    this.perClient.set(request.client, (this.perClient.get(request.client) ?? 0) + 1);
    // ── end of synchronous block ──

    upload.ready = this.createPartFile(upload);
    await upload.ready;
    this.options.logger.info('upload.started', { bytes: request.size, chunks: upload.chunkCount });
    return { uploadId: upload.id, fileId };
  }

  /** The open upload that this request (by its requestId) already started, if any. */
  private startedBy(request: StartUpload): Upload | undefined {
    if (request.requestId === undefined) return undefined;
    for (const upload of this.uploads.values()) {
      const { dropKey, requestId } = upload.request;
      if (dropKey !== request.dropKey || requestId !== request.requestId) continue;
      if (upload.state !== 'open' || !sameStart(upload.request, request)) {
        throw new ApiError('BAD_REQUEST', '"requestId" belongs to another upload');
      }
      return upload;
    }
    return undefined;
  }

  private async createPartFile(upload: Upload): Promise<void> {
    try {
      const handle = await createPart(upload.partPath);
      try {
        await handle.truncate(upload.cipherSize); // sparse: occupies space only as chunks arrive
      } finally {
        await handle.close();
      }
    } catch (err) {
      this.release(upload);
      await removeFile(upload.partPath);
      if (isNoSpace(err)) throw new ApiError('DISK_LOW', 'The server is out of disk space');
      throw err;
    }
  }

  /**
   * Writes chunk `index`. The caller has checked that the declared length matches the layout;
   * `body` yields exactly that many bytes (Node enforces Content-Length). Re-sending a chunk
   * overwrites it with the same ciphertext (encryption is deterministic per index).
   */
  /** The length chunk `index` of an upload in progress must have; throws as `writeChunk` would. */
  chunkLength(dropKey: string, uploadId: string, index: number): number {
    const upload = this.find(dropKey, uploadId);
    if (!Number.isInteger(index) || index < 0 || index >= upload.chunkCount) {
      throw new ApiError('BAD_CHUNK', `Chunk index out of range (0–${upload.chunkCount - 1})`);
    }
    return cipherChunkSize(upload.request.size, index);
  }

  async writeChunk(
    dropKey: string,
    uploadId: string,
    index: number,
    length: number,
    body: AsyncIterable<Uint8Array>,
  ): Promise<void> {
    const expected = this.chunkLength(dropKey, uploadId, index);
    const upload = this.find(dropKey, uploadId);
    if (length !== expected) {
      throw new ApiError('BAD_CHUNK', `Chunk ${index} must be exactly ${expected} bytes`);
    }
    await this.checkKey(upload);
    if (++upload.writes > upload.chunkCount * MAX_WRITES_PER_CHUNK) {
      await this.abort(upload, 'retries');
      throw new ApiError('BAD_CHUNK', 'Too many chunk retries; the upload was cancelled');
    }
    await this.checkDisk(upload, expected);

    upload.writing++; // the idle sweeper skips uploads while a chunk is arriving
    let received = 0;
    try {
      const handle = await open(upload.partPath, 'r+');
      try {
        let offset = cipherChunkOffset(upload.request.size, index);
        for await (const piece of fromClient(body)) {
          received += piece.length;
          // If the upload was cancelled meanwhile, drain (bounded by Content-Length) but don't write.
          if (upload.state !== 'open' || received > expected) continue;
          await writeFully(handle, piece, offset);
          offset += piece.length;
        }
      } finally {
        await handle.close();
      }
    } catch (err) {
      if (err instanceof BodyCut) {
        // A client's doing, not the server's: an error line for each would hide real failures.
        this.options.logger.debug('upload.chunk_cut', { bytes: received });
        throw new ApiError('BAD_CHUNK', `Chunk ${index} was incomplete`);
      }
      // Cancelled meanwhile: its part file may be gone already (ENOENT on open).
      if (upload.state !== 'open') throw new ApiError('NOT_FOUND', 'The upload was cancelled');
      if (isNoSpace(err)) {
        await this.abort(upload, 'disk');
        throw new ApiError(
          'DISK_LOW',
          'The server ran out of disk space; the upload was cancelled',
        );
      }
      throw err;
    } finally {
      upload.writing--;
      upload.lastActivity = this.options.clock.now();
    }
    if (upload.state !== 'open') throw new ApiError('NOT_FOUND', 'The upload was cancelled');
    if (received !== expected) throw new ApiError('BAD_CHUNK', `Chunk ${index} was incomplete`);
    if (upload.received[index] === 0) {
      upload.received[index] = 1;
      upload.receivedCount++;
      upload.written += expected;
    }
  }

  /**
   * Publishes the file. The same, still-valid key that started the upload must be presented. A
   * repeat (its reply was lost, or it still runs) gets the same answer for COMPLETED_KEEP_MS.
   */
  async complete(
    dropKey: string,
    uploadId: string,
    keyHeader: string | undefined,
  ): Promise<FileInfo> {
    const earlier = this.completionOf(dropKey, uploadId);
    if (earlier) {
      if (this.options.keys.authorize(keyHeader).id !== earlier.keyId) {
        throw new ApiError('KEY_INVALID', 'Complete the upload with the key that started it');
      }
      return earlier.file;
    }
    const upload = this.find(dropKey, uploadId);
    await this.checkKey(upload); // revoked or expired since the start: abort, free the space
    const key = this.options.keys.authorize(keyHeader);
    if (key.id !== upload.request.keyId) {
      throw new ApiError('KEY_INVALID', 'Complete the upload with the key that started it');
    }
    if (upload.receivedCount !== upload.chunkCount || upload.writing > 0) {
      throw new ApiError(
        'UPLOAD_INCOMPLETE',
        `${upload.receivedCount} of ${upload.chunkCount} chunk(s) received`,
      );
    }
    upload.state = 'completing';
    const completion: Completion = {
      dropKey,
      keyId: key.id,
      file: this.publish(upload),
      until: Number.POSITIVE_INFINITY,
    };
    this.completions.set(upload.id, completion);
    try {
      const file = await completion.file;
      completion.until = this.options.clock.now() + COMPLETED_KEEP_MS;
      return file;
    } catch (err) {
      this.completions.delete(upload.id);
      throw err;
    }
  }

  /** A `complete` of this drop's upload that is running or finished recently. */
  private completionOf(dropKey: string, uploadId: string): Completion | undefined {
    this.forgetCompletions();
    const completion = this.completions.get(uploadId);
    return completion?.dropKey === dropKey ? completion : undefined;
  }

  private forgetCompletions(): void {
    const now = this.options.clock.now();
    for (const [uploadId, completion] of this.completions) {
      if (completion.until <= now) this.completions.delete(uploadId);
    }
  }

  /** fsync, rename to .bin, write the record, then hand the reservation over to the store. */
  private async publish(upload: Upload): Promise<FileInfo> {
    const { store, clock, keyUsage, logger } = this.options;
    const { request } = upload;
    const paths = store.paths(request.dropKey, upload.fileId);
    let record: FileRecord;
    try {
      const handle = await open(paths.part, 'r+');
      try {
        await handle.sync();
      } finally {
        await handle.close();
      }
      if ((await stat(paths.part)).size !== upload.cipherSize) throw new Error('size mismatch');
      await rename(paths.part, paths.bin);
      const now = clock.now();
      record = {
        v: 1,
        id: upload.fileId,
        size: request.size,
        fileSalt: request.fileSalt,
        meta: request.meta,
        burn: request.burn,
        createdAt: now,
        expiresAt: now + request.ttlSeconds * 1000,
        claimedAt: null,
        keyId: request.keyId,
      };
      await writeFileAtomic(paths.record, JSON.stringify(record));
    } catch (err) {
      await this.abort(upload, 'error');
      await removeFile(paths.bin);
      if (isNoSpace(err)) throw new ApiError('DISK_LOW', 'The server is out of disk space');
      // A purge removed the .part mid-way (abortKey): that is the answer, not the ENOENT it caused.
      if (this.purged(request.keyId)) throw revokedError();
      throw err;
    }
    // A purge that began while the file was written took its file list without it, and abortKey
    // can't stop a publish half-way: so the hand-over checks, with nothing awaited between this
    // check and addRecord. A purge from then on finds the file in the store (review I3).
    if (this.purged(request.keyId)) {
      await this.abort(upload, 'key');
      await removeFile(paths.record);
      await removeFile(paths.bin);
      throw revokedError();
    }
    // Synchronous hand-over from reservation to stored file: quotas never double-count or gap.
    this.release(upload);
    store.addRecord(request.dropKey, record);
    keyUsage.add(request.keyId, chargedBytes(request.size));
    logger.info('upload.completed', { bytes: request.size, chunks: upload.chunkCount });
    return toFileInfo(record);
  }

  async cancel(dropKey: string, uploadId: string): Promise<void> {
    await this.abort(this.find(dropKey, uploadId), 'cancelled');
  }

  /** Aborts every upload of a key (revoked with --purge). */
  async abortKey(keyId: string): Promise<number> {
    const doomed = [...this.uploads.values()].filter((u) => u.request.keyId === keyId);
    for (const upload of doomed) await this.abort(upload, 'key');
    return doomed.length;
  }

  /** Aborts uploads with no activity for DD_PARTIAL_IDLE (called by the sweeper). */
  async sweepIdle(): Promise<number> {
    this.forgetCompletions();
    const cutoff = this.options.clock.now() - this.options.config.partialIdleMs;
    const idle = [...this.uploads.values()].filter(
      (u) => u.state === 'open' && u.writing === 0 && u.lastActivity <= cutoff,
    );
    for (const upload of idle) await this.abort(upload, 'idle');
    return idle.length;
  }

  // ─── internals ─────────────────────────────────────────────────────────────

  private find(dropKey: string, uploadId: string): Upload {
    const upload = this.uploads.get(uploadId);
    // Another drop's upload is indistinguishable from a missing one.
    if (!upload || upload.request.dropKey !== dropKey || upload.state === 'closed') {
      throw new ApiError('NOT_FOUND', 'Unknown or finished upload');
    }
    if (upload.state === 'completing') {
      throw new ApiError('UPLOAD_INCOMPLETE', 'The upload is being completed');
    }
    return upload;
  }

  /**
   * What a key may still upload: its limits less what it uploaded in the last 24 hours, what it
   * has stored, and what its uploads in progress have reserved, in bytes as the quotas count them
   * (`chargedBytes`). Negative if an operator lowered a limit below what's used.
   */
  keyRoom(key: KeyRecord): KeyLimits {
    const { config, store, keyUsage } = this.options;
    const limits = keyLimits(key, config.limits);
    const ofKey = [...this.uploads.values()].filter((u) => u.request.keyId === key.id);
    const reserved = sum(ofKey, charged);
    const stored = store.keyQuotaUsage(key.id);
    return {
      dailyBytes: limits.dailyBytes - keyUsage.dailyBytes(key.id) - reserved,
      liveBytes: limits.liveBytes - stored.bytes - reserved,
      liveFiles: limits.liveFiles - stored.files - ofKey.length,
    };
  }

  private checkQuotas(request: StartUpload, disk: DiskSpace): void {
    const { config, store, keys } = this.options;
    const { limits } = config;
    const { size, dropKey, keyId, client } = request;
    const fail = (code: ErrorCode, message: string): never => {
      throw new ApiError(code, message);
    };

    if (size > limits.maxFileBytes) fail('QUOTA_FILE_SIZE', 'The file is larger than allowed');
    if ((this.perClient.get(client) ?? 0) >= config.rates.activeUploadsPerIp) {
      fail('RATE_LIMITED', 'Too many uploads in progress; wait for some to finish');
    }
    const key = keys.get(keyId);
    if (!key) throw new ApiError('KEY_INVALID', 'Unknown upload key');

    const inFlight = [...this.uploads.values()];
    const ofDrop = inFlight.filter((u) => u.request.dropKey === dropKey);
    // Every byte quota counts a file as at least MIN_FILE_CHARGE (review M2).
    const charge = chargedBytes(size);

    const drop = store.dropQuotaUsage(dropKey);
    if (drop.files + ofDrop.length + 1 > limits.maxDropFiles) {
      fail('QUOTA_DROP_FILES', `A drop holds at most ${limits.maxDropFiles} files`);
    }
    if (drop.bytes + sum(ofDrop, charged) + charge > limits.maxDropBytes) {
      fail('QUOTA_DROP_BYTES', 'Not enough space left in this drop');
    }
    const room = this.keyRoom(key);
    if (charge > room.dailyBytes) {
      fail('QUOTA_KEY_DAILY', "This upload key's daily volume is used up");
    }
    if (charge > room.liveBytes) {
      fail('QUOTA_KEY_LIVE', 'This upload key has too much stored already');
    }
    if (room.liveFiles < 1) {
      fail('QUOTA_KEY_LIVE', 'This upload key has too many files stored already');
    }
    const [refusal] = roomRefusals(this.roomOn(disk), limits, size);
    if (refusal) throw refusal;
  }

  /** The server's room now, with a fresh look at the disk (for GET /status). */
  async room(): Promise<ServerRoom> {
    return this.roomOn(await this.options.statDisk(this.options.config.dataDir));
  }

  private roomOn(disk: DiskSpace): ServerRoom {
    const { minFreePercent } = this.options.config.limits;
    const inFlight = [...this.uploads.values()];
    const totals = this.options.store.totals();
    // Empty files cost the byte floor little, so the inodes have a floor of their own.
    const { freeFiles, totalFiles } = disk;
    const inodes = freeFiles !== undefined && totalFiles;
    return {
      uploadsInProgress: inFlight.length,
      files: totals.files + inFlight.length,
      bytes: totals.bytes + sum(inFlight, charged),
      diskFreeBytes: disk.free - sum(inFlight, (u) => diskNeed(u.request.size) - u.written),
      diskFloorBytes: this.diskFloor(disk),
      diskFreeInodes: inodes ? freeFiles - inFlight.length : null,
      diskFloorInodes: inodes ? Math.ceil((totalFiles * minFreePercent) / 100) : null,
    };
  }

  private diskFloor(disk: DiskSpace): number {
    const { minFreeBytes, minFreePercent } = this.options.config.limits;
    return Math.max(minFreeBytes, Math.ceil((disk.total * minFreePercent) / 100));
  }

  /** Every DISK_RECHECK_BYTES written, statfs again; the upload that crosses the floor stops. */
  private async checkDisk(upload: Upload, bytes: number): Promise<void> {
    this.bytesSinceDiskCheck += bytes;
    if (this.bytesSinceDiskCheck < (this.options.diskRecheckBytes ?? DISK_RECHECK_BYTES)) return;
    this.bytesSinceDiskCheck = 0;
    const disk = await this.options.statDisk(this.options.config.dataDir);
    if (disk.free - bytes < this.diskFloor(disk)) {
      await this.abort(upload, 'disk');
      throw new ApiError('DISK_LOW', 'The server is low on disk space; the upload was cancelled');
    }
  }

  /** A key revoked or expired mid-upload stops the upload at its next chunk. */
  private async checkKey(upload: Upload): Promise<void> {
    const key = this.options.keys.get(upload.request.keyId);
    const status = key ? keyStatus(key, this.options.clock.now()) : 'revoked';
    if (status === 'active') return;
    await this.abort(upload, 'key');
    throw status === 'expired'
      ? new ApiError('KEY_EXPIRED', 'The upload key expired; the upload was cancelled')
      : revokedError();
  }

  /** Whether the key was revoked with --purge, which deletes its files and aborts its uploads. */
  private purged(keyId: string): boolean {
    return this.options.keys.get(keyId)?.purge === true;
  }

  private release(upload: Upload): void {
    if (!this.uploads.delete(upload.id)) return;
    upload.state = 'closed';
    const { client } = upload.request;
    const count = (this.perClient.get(client) ?? 1) - 1;
    if (count > 0) this.perClient.set(client, count);
    else this.perClient.delete(client);
  }

  private async abort(upload: Upload, reason: string): Promise<void> {
    if (upload.state === 'closed') return;
    this.release(upload);
    await removeFile(upload.partPath);
    this.options.logger.info('upload.aborted', { reason, bytes: upload.request.size });
  }
}
