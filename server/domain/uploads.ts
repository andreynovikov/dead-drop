/**
 * Upload sessions (implementation_plan.md §4–§6). An upload reserves its declared size against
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
import { isNotFound, removeFile, writeFileAtomic } from '../lib/atomic-fs.ts';
import type { Clock } from '../lib/clock.ts';
import type { Logger } from '../lib/logger.ts';
import { ApiError } from './errors.ts';
import type { KeyStore } from './key-store.ts';
import type { KeyUsage } from './key-usage.ts';
import { type KeyLimits, type KeyRecord, keyLimits, keyStatus } from './keys.ts';
import { type FileRecord, toFileInfo } from './records.ts';
import type { Store } from './store.ts';

/** Free space as seen by statfs. Injectable so tests can simulate a filling disk. */
export interface DiskSpace {
  readonly free: number;
  readonly total: number;
}
export type StatDisk = (path: string) => Promise<DiskSpace>;

/** Free space is re-checked after this many bytes have been written (by all uploads). */
export const DISK_RECHECK_BYTES = 64 * 1024 * 1024;
/** Each chunk may be sent this many times (first try + client retries) before we give up. */
const MAX_WRITES_PER_CHUNK = 4;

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
}

const sum = (uploads: readonly Upload[], pick: (u: Upload) => number): number =>
  uploads.reduce((total, u) => total + pick(u), 0);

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

function isNoSpace(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'code' in err && err.code === 'ENOSPC';
}

/** The client stopped sending mid-chunk: cancelled, lost its connection, or the server is stopping. */
class BodyCut extends Error {
  override readonly name = 'BodyCut';
}

/** `body`, except that a failure to read it surfaces as BodyCut; a failed write stays itself. */
async function* fromClient(body: AsyncIterable<Uint8Array>): AsyncGenerator<Uint8Array> {
  try {
    for await (const piece of body) yield piece;
  } catch {
    // Only the body's own failures land here: one thrown by the consumer (say, a failed write)
    // closes this generator through return(), which skips catch blocks.
    throw new BodyCut();
  }
}

export class UploadService {
  private readonly options: UploadServiceOptions;
  private readonly uploads = new Map<string, Upload>();
  private readonly perClient = new Map<string, number>();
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
    };
    this.uploads.set(upload.id, upload);
    this.perClient.set(request.client, (this.perClient.get(request.client) ?? 0) + 1);
    // ── end of synchronous block ──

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
    this.options.logger.info('upload.started', { bytes: request.size, chunks: upload.chunkCount });
    return { uploadId: upload.id, fileId };
  }

  /**
   * Writes chunk `index`. The caller has checked that the declared length matches the layout;
   * `body` yields exactly that many bytes (Node enforces Content-Length). Re-sending a chunk
   * overwrites it with the same ciphertext (encryption is deterministic per index).
   */
  async writeChunk(
    dropKey: string,
    uploadId: string,
    index: number,
    length: number,
    body: AsyncIterable<Uint8Array>,
  ): Promise<void> {
    const upload = this.find(dropKey, uploadId);
    if (!Number.isInteger(index) || index < 0 || index >= upload.chunkCount) {
      throw new ApiError('BAD_CHUNK', `Chunk index out of range (0–${upload.chunkCount - 1})`);
    }
    const expected = cipherChunkSize(upload.request.size, index);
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
          await handle.write(piece, 0, piece.length, offset);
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

  /** Publishes the file. The same, still-valid key that started the upload must be presented. */
  async complete(
    dropKey: string,
    uploadId: string,
    keyHeader: string | undefined,
  ): Promise<FileInfo> {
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
      throw err;
    }
    // Synchronous hand-over from reservation to stored file: quotas never double-count or gap.
    this.release(upload);
    store.addRecord(request.dropKey, record);
    keyUsage.add(request.keyId, request.size);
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
   * has stored, and what its uploads in progress have reserved. Negative if an operator lowered
   * a limit below what's used.
   */
  keyRoom(key: KeyRecord): KeyLimits {
    const { config, store, keyUsage } = this.options;
    const limits = keyLimits(key, config.limits);
    const reserved = sum(
      [...this.uploads.values()].filter((u) => u.request.keyId === key.id),
      (u) => u.request.size,
    );
    return {
      dailyBytes: limits.dailyBytes - keyUsage.dailyBytes(key.id) - reserved,
      liveBytes: limits.liveBytes - store.keyQuotaUsage(key.id).bytes - reserved,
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
    const bytesOf = (u: Upload) => u.request.size;

    const drop = store.dropQuotaUsage(dropKey);
    if (drop.files + ofDrop.length + 1 > limits.maxDropFiles) {
      fail('QUOTA_DROP_FILES', `A drop holds at most ${limits.maxDropFiles} files`);
    }
    if (drop.bytes + sum(ofDrop, bytesOf) + size > limits.maxDropBytes) {
      fail('QUOTA_DROP_BYTES', 'Not enough space left in this drop');
    }
    const room = this.keyRoom(key);
    if (size > room.dailyBytes) {
      fail('QUOTA_KEY_DAILY', "This upload key's daily volume is used up");
    }
    if (size > room.liveBytes) {
      fail('QUOTA_KEY_LIVE', 'This upload key has too much stored already');
    }
    if (store.totals().bytes + sum(inFlight, bytesOf) + size > limits.maxTotalBytes) {
      fail('QUOTA_GLOBAL', 'The server is full');
    }
    const pending = sum(inFlight, (u) => u.cipherSize - u.written);
    if (disk.free - pending - cipherSize(size) < this.diskFloor(disk)) {
      fail('DISK_LOW', 'The server is low on disk space');
    }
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
      : new ApiError('KEY_INVALID', 'The upload key was revoked; the upload was cancelled');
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
