/**
 * Uploading one file: encrypt metadata, reserve the upload, then encrypt and PUT the chunks with a
 * few in flight at once, retrying transient failures with backoff, and complete. Any failure or
 * cancellation releases the server-side reservation (best effort; the server also purges idle
 * uploads). Memory stays bounded: each worker holds one chunk at a time.
 */
import { type FileInfo, ID_BYTES } from '../../../shared/contract.ts';
import { base64urlEncode } from '../../../shared/encoding.ts';
import { chunkCount, plainChunkSize } from '../../../shared/layout.ts';
import {
  deriveFileKey,
  encryptBlobChunk,
  encryptMeta,
  fileMetaFrom,
  newFileSalt,
  randomBytes,
} from './crypto.ts';
import { linkedController, type RetryPolicy, withRetries } from './retry.ts';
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
}

export async function uploadFile(
  session: DropSession,
  file: UploadSource,
  options: UploadOptions,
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
  const { uploadId } = await withRetries(
    () =>
      session.withTicket((ticket) => api.createUpload(ticket, options.key, request, outer), outer),
    options,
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
        await withRetries(
          () =>
            session.chunkSlots.run(
              () =>
                session.withTicket(
                  (ticket) => api.putChunk(ticket, uploadId, index, data, signal),
                  signal,
                ),
              signal,
            ),
          options,
          signal,
        );
        sent += plainChunkSize(file.size, index);
        options.onProgress?.({ sentBytes: sent, totalBytes: file.size });
      }
    };
    const workers = Math.max(1, Math.min(options.concurrency ?? UPLOAD_CONCURRENCY, count));
    await Promise.all(Array.from({ length: workers }, worker));
    // The server answers a repeated complete with the same file, so it's safe to retry.
    const { file: info } = await withRetries(
      () =>
        session.withTicket(
          (ticket) => api.completeUpload(ticket, options.key, uploadId, signal),
          signal,
        ),
      options,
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
