/**
 * Uploading one file: encrypt metadata, reserve the upload, then encrypt and PUT the chunks with a
 * few in flight at once, retrying transient failures with backoff, and complete. When a failure
 * outlasts the retries (the network is gone), the caller may pause the upload and resume it later
 * (`onStall`, review H1). Any failure or cancellation releases the server-side reservation (best
 * effort; the server also purges idle uploads). Memory stays bounded: each worker holds one chunk
 * at a time.
 */
import { type FileInfo, ID_BYTES } from '../../../shared/contract.ts';
import { base64urlEncode } from '../../../shared/encoding.ts';
import { chunkCount, plainChunkSize } from '../../../shared/layout.ts';
import { ApiClientError } from './api.ts';
import {
  deriveFileKey,
  encryptBlobChunk,
  encryptMeta,
  fileMetaFrom,
  newFileSalt,
  randomBytes,
} from './crypto.ts';
import { linkedController, type RetryPolicy, untilAborted, withRetries } from './retry.ts';
import type { DropSession } from './session.ts';

export const UPLOAD_CONCURRENCY = 3;

/** A File (browsers and Node have it); only Blob reads plus name and date are used. */
export type UploadSource = Blob & { readonly name: string; readonly lastModified: number };

export interface UploadProgress {
  /** Plaintext bytes the server has acknowledged. */
  readonly sentBytes: number;
  readonly totalBytes: number;
}

export interface UploadOptions extends RetryPolicy {
  readonly key: string;
  readonly ttlSeconds: number;
  readonly burn: boolean;
  readonly signal?: AbortSignal;
  readonly onProgress?: (progress: UploadProgress) => void;
  readonly concurrency?: number;
  /**
   * Called when a request still fails after its retries for a reason a retry may fix (the
   * network, a server restarting). The upload pauses until the promise resolves, then tries again
   * where it stopped; a rejection (or an abort) gives up. Requests failing together share one
   * pause. Without it, the upload fails at once.
   */
  readonly onStall?: (error: ApiClientError) => Promise<void>;
}

export async function uploadFile(
  session: DropSession,
  file: UploadSource,
  options: UploadOptions,
): Promise<FileInfo> {
  for (;;) {
    const stalls = new Stalls(options);
    try {
      return await upload(session, file, options, stalls);
    } catch (err) {
      // The server forgot the upload while it was paused (idle too long, or restarted): the
      // page still has the file, so it starts over.
      if (stalls.paused && !options.signal?.aborted && isGone(err)) continue;
      throw err;
    }
  }
}

const isGone = (err: unknown): boolean => err instanceof ApiClientError && err.code === 'NOT_FOUND';

/** Retries a request, then pauses it through `onStall` for as long as the caller agrees. */
class Stalls {
  private readonly options: UploadOptions;
  /** The pause in progress: requests failing together share it. */
  private pause: Promise<void> | undefined;
  /** The upload paused at least once. */
  paused = false;

  constructor(options: UploadOptions) {
    this.options = options;
  }

  async persist<T>(request: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const { onStall } = this.options;
    for (;;) {
      try {
        return await withRetries(request, this.options, signal);
      } catch (err) {
        if (!onStall || signal?.aborted || !(err instanceof ApiClientError) || !err.retryable) {
          throw err;
        }
        this.paused = true;
        this.pause ??= onStall(err).finally(() => {
          this.pause = undefined;
        });
        await (signal ? untilAborted(this.pause, signal) : this.pause);
      }
    }
  }
}

async function upload(
  session: DropSession,
  file: UploadSource,
  options: UploadOptions,
  stalls: Stalls,
): Promise<FileInfo> {
  const { api } = session;
  const outer = options.signal;
  outer?.throwIfAborted();

  const fileSalt = newFileSalt();
  const [meta, fileKey] = await Promise.all([
    encryptMeta(session.keys, fileSalt, fileMetaFrom(file)),
    deriveFileKey(session.keys, fileSalt),
  ]);
  const count = chunkCount(file.size);
  const request = {
    size: file.size,
    chunkCount: count,
    fileSalt: base64urlEncode(fileSalt),
    meta,
    ttlSeconds: options.ttlSeconds,
    burn: options.burn,
    // The same in every retry: a retry after a lost reply gets the upload already started.
    requestId: base64urlEncode(randomBytes(ID_BYTES)),
  };
  const { uploadId } = await stalls.persist(
    () =>
      session.withTicket((ticket) => api.createUpload(ticket, options.key, request, outer), outer),
    outer,
  );
  session.uploadBegun(uploadId);

  const { controller: inner, dispose } = linkedController(outer);
  const { signal } = inner;

  try {
    let next = 0;
    let sent = 0;
    options.onProgress?.({ sentBytes: 0, totalBytes: file.size });
    const worker = async (): Promise<void> => {
      for (;;) {
        signal.throwIfAborted();
        const index = next++;
        if (index >= count) return;
        const data = await encryptBlobChunk(fileKey, file, index);
        await stalls.persist(
          () =>
            session.chunkSlots.run(
              () =>
                session.withTicket(
                  (ticket) => api.putChunk(ticket, uploadId, index, data, signal),
                  signal,
                ),
              signal,
            ),
          signal,
        );
        sent += plainChunkSize(file.size, index);
        options.onProgress?.({ sentBytes: sent, totalBytes: file.size });
      }
    };
    const workers = Math.max(1, Math.min(options.concurrency ?? UPLOAD_CONCURRENCY, count));
    await Promise.all(Array.from({ length: workers }, worker));
    // The server answers a repeated complete with the same file, so it's safe to retry.
    const { file: info } = await stalls.persist(
      () =>
        session.withTicket(
          (ticket) => api.completeUpload(ticket, options.key, uploadId, signal),
          signal,
        ),
      signal,
    );
    session.uploadPublished(uploadId);
    return info;
  } catch (err) {
    inner.abort();
    // Release the reservation (retried, and kept for later if the network is down). It never
    // throws, so it can't hide the real error.
    await session.release(uploadId, options);
    throw outer?.aborted ? outer.reason : err;
  } finally {
    dispose();
  }
}
