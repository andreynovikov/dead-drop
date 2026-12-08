/**
 * Messages between the page and the download service worker (web/src/sw.ts). Types and constants
 * only, so both sides can import it.
 *
 * The page posts a StartDownload to the worker with a MessagePort and, once the worker replied
 * "ready" (a fetch may otherwise overtake the message), loads DOWNLOAD_SCOPE + id in a hidden
 * iframe. Both paths are relative to the app's root (web/src/ui/base.ts), which is `/` or the
 * DD_BASE_PATH. The worker answers that request with a streaming
 * response and asks the page for each chunk over the port ("pull"), so the page decrypts only as
 * fast as the browser writes to disk. Keys never reach the worker: it sees only plaintext chunks.
 */

/** The worker's scope: it controls nothing but these synthetic download URLs. */
export const DOWNLOAD_SCOPE = '_download/';
export const SW_URL = 'sw.js';

/** Posted to the worker itself, with the download's MessagePort transferred alongside. */
export interface StartDownload {
  readonly type: 'download';
  /** Random, single use; the only thing in the URL (never the name: URLs end up in logs). */
  readonly id: string;
  readonly name: string;
  readonly size: number;
}

/** Posted to the worker every few seconds while a download runs, so the browser keeps it alive. */
export interface KeepAlive {
  readonly type: 'ping';
}

export type WorkerMessage = StartDownload | KeepAlive;

/** Page → worker, on the port. */
export type PageMessage =
  | { readonly type: 'chunk'; readonly bytes: Uint8Array }
  | { readonly type: 'end' }
  | { readonly type: 'abort' };

/** Worker → page, on the port. */
export type WorkerReply =
  /** The download is registered: the page may now request its URL. */
  | { readonly type: 'ready' }
  /** The browser requested the download URL and got the streaming response: bytes will flow. */
  | { readonly type: 'started' }
  /** The worker couldn't answer the request (the page then uses a Blob). */
  | { readonly type: 'failed' }
  /** Send the next chunk. */
  | { readonly type: 'pull' }
  /** The user cancelled the download in the browser. */
  | { readonly type: 'cancel' };
