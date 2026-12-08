/**
 * Published files (implementation_plan.md §4): ciphertext chunks for download, the downloader's
 * claim on burn files, and deletion. Uploading lives in uploads.ts, expiry in sweeper.ts.
 *
 * A burn file is claimed by the first browser that fully decrypts it. From then on chunk 0 is
 * GONE, so no new download can start, while downloads already past chunk 0 have the grace period
 * to finish. Anyone holding the password could download the file before the claim anyway; burn
 * limits how long it stays available, not who can read it.
 */

import { open } from 'node:fs/promises';
import type { Readable } from 'node:stream';
import type { ClaimResponse } from '../../shared/contract.ts';
import { chunkCount, cipherChunkOffset, cipherChunkSize } from '../../shared/layout.ts';
import { isNotFound } from '../lib/atomic-fs.ts';
import type { Clock } from '../lib/clock.ts';
import type { Logger } from '../lib/logger.ts';
import { ApiError } from './errors.ts';
import type { IndexedFile } from './records.ts';
import type { Store } from './store.ts';

export interface FileServiceOptions {
  readonly store: Store;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly burnGraceMs: number;
}

export interface ChunkStream {
  /** Exact ciphertext length of the chunk (the response's Content-Length). */
  readonly length: number;
  readonly stream: Readable;
}

export class FileService {
  private readonly options: FileServiceOptions;

  constructor(options: FileServiceOptions) {
    this.options = options;
  }

  /** Opens chunk `index` of a file for reading. The file handle closes when the stream ends. */
  async openChunk(dropKey: string, fileId: string, index: number): Promise<ChunkStream> {
    const record = this.available(dropKey, fileId);
    if (index >= chunkCount(record.size)) {
      throw new ApiError(
        'BAD_CHUNK',
        `Chunk index out of range (0–${chunkCount(record.size) - 1})`,
      );
    }
    if (index === 0 && record.claimedAt !== null) {
      throw new ApiError('GONE', 'This file was deleted after its first download');
    }
    const length = cipherChunkSize(record.size, index);
    const start = cipherChunkOffset(record.size, index);
    let handle: Awaited<ReturnType<typeof open>>;
    try {
      handle = await open(this.options.store.paths(dropKey, fileId).bin, 'r');
    } catch (err) {
      if (isNotFound(err)) throw notFound(); // deleted between the lookup and the open
      throw err;
    }
    // An open handle keeps reading even if the file is deleted meanwhile (POSIX semantics).
    const stream = handle.createReadStream({ start, end: start + length - 1, autoClose: true });
    return { length, stream };
  }

  /** The downloader confirms it decrypted the whole file. Burn files are deleted after the grace. */
  async claim(dropKey: string, fileId: string): Promise<ClaimResponse> {
    const { store, clock, logger, burnGraceMs } = this.options;
    const record = this.available(dropKey, fileId);
    if (!record.burn) return { deleted: false, deleteAt: null };
    const claimed = await store.claim(dropKey, fileId, clock.now());
    if (!claimed || claimed.claimedAt === null) throw notFound();
    if (record.claimedAt === null) logger.info('file.claimed', { bytes: claimed.size });
    return { deleted: true, deleteAt: claimed.claimedAt + burnGraceMs };
  }

  async delete(dropKey: string, fileId: string): Promise<void> {
    const record = await this.options.store.deleteFile(dropKey, fileId);
    if (!record) throw notFound();
    this.options.logger.info('file.deleted', { reason: 'manual', bytes: record.size });
  }

  /** Deletes every file of the drop; returns how many of them were still available. */
  async deleteAll(dropKey: string): Promise<number> {
    const { store, clock, logger } = this.options;
    const now = clock.now();
    let deleted = 0;
    let bytes = 0;
    for (const record of store.recordsOf(dropKey)) {
      const available = store.isAvailable(record, now);
      if (!(await store.deleteFile(dropKey, record.id))) continue;
      bytes += record.size;
      if (available) deleted++;
    }
    logger.info('file.deleted', { reason: 'all', files: deleted, bytes });
    return deleted;
  }

  /** The record if the file may be downloaded; NOT_FOUND or GONE otherwise. */
  private available(dropKey: string, fileId: string): IndexedFile {
    const { store, clock } = this.options;
    // Another drop's file is indistinguishable from a missing one.
    const record = store.getRecord(dropKey, fileId);
    if (!record) throw notFound();
    const now = clock.now();
    if (record.expiresAt <= now) throw new ApiError('GONE', 'This file has expired');
    if (!store.isAvailable(record, now)) {
      throw new ApiError('GONE', 'This file was deleted after its first download');
    }
    return record;
  }
}

function notFound(): ApiError {
  return new ApiError('NOT_FOUND', 'No such file');
}
