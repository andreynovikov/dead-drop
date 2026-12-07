/**
 * Uploading one file: encrypt metadata, reserve the upload, then encrypt and PUT the chunks with a
 * few in flight at once, retrying transient failures with backoff, and complete. Any failure or
 * cancellation releases the server-side reservation (best effort; the server also purges idle
 * uploads). Memory stays bounded: each worker holds one chunk at a time.
 */
import type { FileInfo } from '../../../shared/contract.ts';
import { base64urlEncode } from '../../../shared/encoding.ts';
import { chunkCount, plainChunkSize } from '../../../shared/layout.ts';
import { ApiClientError } from './api.ts';
import {
  deriveFileKey,
  encryptBlobChunk,
  encryptMeta,
  fileMetaFrom,
  newFileSalt,
} from './crypto.ts';
import type { DropSession } from './session.ts';

export const UPLOAD_CONCURRENCY = 3;
export const UPLOAD_RETRIES = 3;

/** A File (browsers and Node have it); only Blob reads plus name and date are used. */
export type UploadSource = Blob & { readonly name: string; readonly lastModified: number };

export interface UploadProgress {
  /** Plaintext bytes the server has acknowledged. */
  readonly sentBytes: number;
  readonly totalBytes: number;
}

export interface UploadOptions {
  readonly key: string;
  readonly ttlSeconds: number;
  readonly burn: boolean;
  readonly signal?: AbortSignal;
  readonly onProgress?: (progress: UploadProgress) => void;
  readonly concurrency?: number;
  /** Retries per chunk after the first attempt. */
  readonly retries?: number;
  /** Delay before retry number `attempt` (1-based). */
  readonly retryDelayMs?: (attempt: number) => number;
}

/** 0.5 s, 1 s, 2 s … with ±25 % jitter so many clients don't retry in lockstep. */
export function backoffDelay(attempt: number): number {
  return 500 * 2 ** (attempt - 1) * (0.75 + Math.random() * 0.5);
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
  const { uploadId } = await session.withTicket(
    (ticket) =>
      api.createUpload(
        ticket,
        options.key,
        {
          size: file.size,
          chunkCount: count,
          fileSalt: base64urlEncode(fileSalt),
          meta,
          ttlSeconds: options.ttlSeconds,
          burn: options.burn,
        },
        outer,
      ),
    outer,
  );

  // Our own controller: a failing chunk stops its siblings even if the caller never aborts.
  const inner = new AbortController();
  const forward = () => inner.abort(outer?.reason);
  outer?.addEventListener('abort', forward, { once: true });
  const { signal } = inner;
  const retries = options.retries ?? UPLOAD_RETRIES;
  const delay = options.retryDelayMs ?? backoffDelay;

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
            session.withTicket(
              (ticket) => api.putChunk(ticket, uploadId, index, data, signal),
              signal,
            ),
          retries,
          delay,
          signal,
        );
        sent += plainChunkSize(file.size, index);
        options.onProgress?.({ sentBytes: sent, totalBytes: file.size });
      }
    };
    const workers = Math.max(1, Math.min(options.concurrency ?? UPLOAD_CONCURRENCY, count));
    await Promise.all(Array.from({ length: workers }, worker));
    const { file: info } = await session.withTicket(
      (ticket) => api.completeUpload(ticket, options.key, uploadId, signal),
      signal,
    );
    return info;
  } catch (err) {
    inner.abort();
    // Release the reservation; never let a failure here hide the real error.
    await session.withTicket((ticket) => api.cancelUpload(ticket, uploadId)).catch(() => undefined);
    throw outer?.aborted ? outer.reason : err;
  } finally {
    outer?.removeEventListener('abort', forward);
  }
}

async function withRetries<T>(
  attempt: () => Promise<T>,
  retries: number,
  delay: (attempt: number) => number,
  signal: AbortSignal,
): Promise<T> {
  for (let failures = 0; ; failures++) {
    try {
      return await attempt();
    } catch (err) {
      const retryable = err instanceof ApiClientError && err.retryable;
      if (signal.aborted || !retryable || failures >= retries) throw err;
      await sleep(delay(failures + 1), signal);
    }
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}
