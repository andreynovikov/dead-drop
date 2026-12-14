/**
 * Downloading one file: decrypt its metadata, fetch the ciphertext chunks in order (a couple
 * ahead), decrypt and verify each, and hand the plaintext to a sink. The layout fixes every
 * chunk's length and which one is final, so a server that truncates, extends, reorders or
 * swaps chunks makes decryption fail. A burn file is claimed only after the last chunk was
 * verified and the sink closed: a failed or tampered download never burns a file.
 */
import type { FileInfo } from '../../../shared/contract.ts';
import { type Bytes, base64urlDecode } from '../../../shared/encoding.ts';
import { chunkCount, cipherChunkSize } from '../../../shared/layout.ts';
import {
  CryptoError,
  decryptFileChunk,
  decryptMeta,
  deriveFileKey,
  type FileMeta,
} from './crypto.ts';
import { linkedController, type RetryPolicy, untilAborted, withRetries } from './retry.ts';
import type { DropSession } from './session.ts';

/** Chunks fetched ahead of the one being decrypted. Memory: about (2 + this) × 4 MiB. */
export const DOWNLOAD_READ_AHEAD = 2;

/** Where decrypted bytes go: a stream to disk (StreamSink) or memory (BlobSink). */
export interface DownloadSink {
  /**
   * Called in order with each verified plaintext chunk; may apply backpressure. A cancelled
   * download stops waiting for it and calls `abort()`, which should end the wait.
   */
  write(plaintext: Bytes): Promise<void>;
  /** Every chunk was verified and written. */
  close(): Promise<void>;
  /** The download failed or was cancelled: discard everything written. */
  abort(reason: unknown): Promise<void>;
}

/** Opens a sink once the metadata (name, type) is known. */
export type SinkFactory = (meta: FileMeta, file: FileInfo) => DownloadSink | Promise<DownloadSink>;

/**
 * BlobSink folds the chunks it holds into its Blob once they add up to this much. A Blob copies what
 * it's built from, so building it once at the end held the file twice (review M10); folding holds
 * the Blob plus at most this much, and lets the browser keep the Blob outside the page's heap.
 */
export const BLOB_FOLD_BYTES = 64 * 1024 * 1024;

/** Collects the file in memory; `blob()` after the download. */
export class BlobSink implements DownloadSink {
  private readonly type: string;
  private readonly foldBytes: number;
  /** Chunks not yet folded into `folded`, and their total length. */
  private parts: Bytes[] = [];
  private partBytes = 0;
  private folded: Blob | undefined;
  private result: Blob | undefined;

  constructor(type = '', foldBytes = BLOB_FOLD_BYTES) {
    this.type = type;
    this.foldBytes = foldBytes;
  }

  async write(plaintext: Bytes): Promise<void> {
    this.parts.push(plaintext);
    this.partBytes += plaintext.length;
    if (this.partBytes >= this.foldBytes) this.fold();
  }

  async close(): Promise<void> {
    this.fold();
    this.result = this.folded;
    this.folded = undefined;
  }

  async abort(): Promise<void> {
    this.parts = [];
    this.partBytes = 0;
    this.folded = undefined;
  }

  /** A Blob built from Blobs refers to their contents rather than copying them. */
  private fold(): void {
    const parts = this.folded ? [this.folded, ...this.parts] : this.parts;
    this.folded = new Blob(parts, { type: this.type });
    this.parts = [];
    this.partBytes = 0;
  }

  blob(): Blob {
    if (!this.result) throw new Error('the download has not finished');
    return this.result;
  }
}

/** Writes to a WritableStream (in the browser, one that a service worker turns into a file). */
export class StreamSink implements DownloadSink {
  private readonly writer: WritableStreamDefaultWriter<Uint8Array>;

  constructor(stream: WritableStream<Uint8Array>) {
    this.writer = stream.getWriter();
  }

  async write(plaintext: Bytes): Promise<void> {
    await this.writer.ready;
    await this.writer.write(plaintext);
  }

  close(): Promise<void> {
    return this.writer.close();
  }

  async abort(reason: unknown): Promise<void> {
    await this.writer.abort(reason).catch(() => undefined);
  }
}

export interface DownloadProgress {
  /** Plaintext bytes verified and written. */
  readonly receivedBytes: number;
  readonly totalBytes: number;
}

export interface DownloadOptions extends RetryPolicy {
  readonly signal?: AbortSignal;
  readonly onProgress?: (progress: DownloadProgress) => void;
  readonly readAhead?: number;
}

export interface DownloadResult {
  readonly meta: FileMeta;
  /** A burn file whose deletion the server confirmed. False for keep files. */
  readonly claimed: boolean;
}

export async function downloadFile(
  session: DropSession,
  file: FileInfo,
  openSink: SinkFactory,
  options: DownloadOptions = {},
): Promise<DownloadResult> {
  const { api } = session;
  const outer = options.signal;
  outer?.throwIfAborted();

  const salt = base64urlDecode(file.fileSalt);
  const meta = await decryptMeta(session.keys, salt, file.meta);
  // The listed size decides the layout; the authenticated metadata must agree with it.
  if (meta.size !== file.size) {
    throw new CryptoError('BAD_META', 'the listed size does not match the encrypted metadata');
  }
  const fileKey = await deriveFileKey(session.keys, salt);
  const sink = await openSink(meta, file);

  const { controller: inner, dispose } = linkedController(outer);
  const { signal } = inner;
  const count = chunkCount(file.size);
  const readAhead = Math.max(0, options.readAhead ?? DOWNLOAD_READ_AHEAD);
  const fetchChunk = (index: number): Promise<Bytes> =>
    withRetries(
      () =>
        session.chunkSlots.run(
          () =>
            session.withTicket(
              (ticket) =>
                api.getChunk(ticket, file.id, index, signal, cipherChunkSize(file.size, index)),
              signal,
            ),
          signal,
        ),
      options,
      signal,
    );

  const pending: Promise<Bytes>[] = [];
  try {
    let next = 0;
    let received = 0;
    options.onProgress?.({ receivedBytes: 0, totalBytes: file.size });
    for (let index = 0; index < count; index++) {
      while (next < count && pending.length <= readAhead) {
        const fetching = fetchChunk(next++);
        fetching.catch(() => undefined); // awaited in turn; don't report it unhandled meanwhile
        pending.push(fetching);
      }
      const ciphertext = await (pending.shift() as Promise<Bytes>);
      const plaintext = await decryptFileChunk(fileKey, file.size, index, ciphertext);
      signal.throwIfAborted();
      // A sink may wait for the browser, which can stop reading (download paused, a prompt
      // open): cancelling must not wait for it.
      await untilAborted(sink.write(plaintext), signal);
      received += plaintext.length;
      options.onProgress?.({ receivedBytes: received, totalBytes: file.size });
    }
    await untilAborted(sink.close(), signal);
  } catch (err) {
    inner.abort();
    await sink.abort(err).catch(() => undefined);
    throw outer?.aborted ? outer.reason : err;
  } finally {
    dispose();
  }

  // Only now, with every byte verified and delivered, may a burn file be claimed. The download
  // itself succeeded either way, so a failed claim is reported, not thrown.
  let claimed = false;
  if (file.burn) {
    claimed = await withRetries(
      () => session.withTicket((ticket) => api.claim(ticket, file.id)),
      options,
    ).then(
      (response) => response.deleted,
      () => false,
    );
  }
  return { meta, claimed };
}

export type DownloadOutcome =
  | { readonly file: FileInfo; readonly ok: true; readonly result: DownloadResult }
  | { readonly file: FileInfo; readonly ok: false; readonly error: unknown };

export interface DownloadAllOptions extends RetryPolicy {
  readonly signal?: AbortSignal;
  readonly onFileStart?: (file: FileInfo, position: number) => void;
  readonly onProgress?: (file: FileInfo, progress: DownloadProgress) => void;
  readonly readAhead?: number;
}

/**
 * "Download all": one file after another (decision 20). A file that fails (expired, burned by
 * someone else, tampered) is reported and the rest continue; cancelling stops the whole run.
 */
export async function downloadAll(
  session: DropSession,
  files: readonly FileInfo[],
  openSink: SinkFactory,
  options: DownloadAllOptions = {},
): Promise<DownloadOutcome[]> {
  const outcomes: DownloadOutcome[] = [];
  for (const [position, file] of files.entries()) {
    options.signal?.throwIfAborted();
    options.onFileStart?.(file, position);
    try {
      const result = await downloadFile(session, file, openSink, {
        ...options,
        onProgress: (progress) => options.onProgress?.(file, progress),
      });
      outcomes.push({ file, ok: true, result });
    } catch (error) {
      if (options.signal?.aborted) throw options.signal.reason;
      outcomes.push({ file, ok: false, error });
    }
  }
  return outcomes;
}
