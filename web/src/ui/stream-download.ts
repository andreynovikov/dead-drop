/**
 * Page side of the download service worker (web/src/sw.ts, protocol in web/src/sw-protocol.ts):
 * registers the worker, announces each download to it over a MessageChannel, starts the download
 * with a hidden iframe, then feeds it decrypted chunks as the browser asks for them.
 */

import { COVER_DOWNLOAD_SCOPE, COVER_DOWNLOAD_WORKER } from '../../../shared/contract.ts';
import { base64urlEncode } from '../../../shared/encoding.ts';
import { type FileMeta, randomBytes } from '../core/crypto.ts';
import type { DownloadSink } from '../core/download.ts';
import { safeFileName } from '../core/filename.ts';
import {
  DOWNLOAD_SCOPE,
  type PageMessage,
  type StartDownload,
  SW_URL,
  type WorkerMessage,
  type WorkerReply,
} from '../sw-protocol.ts';
import { appUrl, COVERED } from './base.ts';
import { h } from './dom.ts';

/** The worker's script and scope: in cover mode (M14) under the names the server gives them there. */
const WORKER = COVERED ? COVER_DOWNLOAD_WORKER : SW_URL;
const SCOPE = COVERED ? COVER_DOWNLOAD_SCOPE : DOWNLOAD_SCOPE;

const ACTIVATE_TIMEOUT_MS = 10_000;
/** How long the worker, then the browser, may take to start a download before we use a Blob. */
const START_TIMEOUT_MS = 10_000;
/** Browsers stop an idle service worker after about 30 s; a message resets that clock. */
const KEEP_ALIVE_MS = 10_000;
/** Some browsers cancel a download whose iframe is removed too early. */
const IFRAME_LINGER_MS = 60_000;
/**
 * How long the browser may stop reading before the download fails (paused, or held by a prompt
 * such as Chrome's "download multiple files"). A failed download is never claimed.
 */
const STALL_TIMEOUT_MS = 120_000;

/**
 * Browsers whose service workers can stream a download. Safari and every iOS browser (all WebKit)
 * can't do it reliably, nor can Firefox on Android; Send excludes the same ones.
 */
export function canStreamDownloads(): boolean {
  if (!window.isSecureContext || !('serviceWorker' in navigator)) return false;
  if (typeof ReadableStream !== 'function' || typeof MessageChannel !== 'function') return false;
  const ua = navigator.userAgent;
  const appleWebKit = /AppleWebKit\//.test(ua) && !/(Chrome|Chromium)\//.test(ua);
  const firefoxAndroid = /Android/.test(ua) && /Firefox\//.test(ua);
  return !appleWebKit && !firefoxAndroid;
}

/** The registration's active worker, waiting for an installing one to activate. */
function activeWorker(registration: ServiceWorkerRegistration): Promise<ServiceWorker | null> {
  if (registration.active) return Promise.resolve(registration.active);
  const next = registration.installing ?? registration.waiting;
  if (!next) return Promise.resolve(null);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(registration.active), ACTIVATE_TIMEOUT_MS);
    next.addEventListener('statechange', () => {
      if (next.state === 'activated' || next.state === 'redundant') {
        clearTimeout(timer);
        resolve(registration.active);
      }
    });
  });
}

/**
 * The browser ended a streamed download before its end: the user cancelled it there, or the
 * browser refused it. Chrome and Edge refuse every download after the first one of a page when
 * the site's "Automatic downloads" setting is Block, even downloads the user clicked for, and
 * Chromium's "download multiple files" prompt refuses one if it's answered with Block. The page
 * can't tell a refusal from a cancel.
 */
export class DownloadEndedByBrowser extends Error {
  constructor() {
    super('The browser ended the download');
    this.name = 'DownloadEndedByBrowser';
  }
}

const cancelled = (): DOMException => new DOMException('The download was cancelled', 'AbortError');
const stalled = (): DOMException =>
  new DOMException('The browser stopped reading the download', 'TimeoutError');

/** Resolves `promise`'s value, or `fallback` after `ms`. */
function within<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(fallback), ms);
    void promise.then((value) => {
      clearTimeout(timer);
      resolve(value);
    });
  });
}

/**
 * Streams one download through the worker: each write waits until the browser wants more. The
 * worker's stream asks for one chunk before the browser reads anything, so `close()` also waits
 * until the browser has taken the last chunk: only then may a burn file be claimed.
 */
class PortSink implements DownloadSink {
  /** The worker registered the download (its URL may be requested now). */
  readonly ready: Promise<void>;
  /** The browser requested the download URL (true), or the worker couldn't answer it (false). */
  readonly started: Promise<boolean>;
  private readonly port: MessagePort;
  private readonly onDone: () => void;
  private credits = 0;
  private finished = false;
  /** The browser cancelled the worker's stream (see DownloadEndedByBrowser). */
  private endedByBrowser = false;
  private wakeWriter: (() => void) | undefined;

  constructor(port: MessagePort, onDone: () => void) {
    this.port = port;
    this.onDone = onDone;
    let isReady!: () => void;
    let isStarted!: (started: boolean) => void;
    this.ready = new Promise((resolve) => {
      isReady = resolve;
    });
    this.started = new Promise((resolve) => {
      isStarted = resolve;
    });
    port.onmessage = (event: MessageEvent<WorkerReply>) => {
      const reply = event.data;
      if (reply.type === 'ready') {
        isReady();
      } else if (reply.type === 'started') {
        isStarted(true);
      } else if (reply.type === 'failed') {
        isStarted(false);
      } else if (reply.type === 'pull') {
        this.credits++;
      } else {
        // The browser cancelled the stream: the user cancelled the download there, or the
        // browser refused it.
        this.endedByBrowser = true;
        this.done();
      }
      this.wakeWriter?.();
    };
  }

  async write(plaintext: Uint8Array): Promise<void> {
    await this.nextPull();
    this.post({ type: 'chunk', bytes: plaintext });
  }

  async close(): Promise<void> {
    // The pull after the last chunk means the browser took it.
    await this.nextPull();
    this.post({ type: 'end' });
    this.done();
  }

  /**
   * Waits until the browser wants another chunk; throws if the download ended meanwhile
   * (ended by the browser, or aborted here) or the browser stopped reading.
   */
  private async nextPull(): Promise<void> {
    while (this.credits === 0 && !this.finished) {
      // Any message from the worker restarts the clock.
      const woke = await new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(false), STALL_TIMEOUT_MS);
        this.wakeWriter = () => {
          clearTimeout(timer);
          resolve(true);
        };
      });
      this.wakeWriter = undefined;
      if (!woke) throw stalled();
    }
    if (this.finished) throw this.endedByBrowser ? new DownloadEndedByBrowser() : cancelled();
    this.credits--;
  }

  async abort(): Promise<void> {
    this.post({ type: 'abort' });
    this.done();
  }

  private post(message: PageMessage): void {
    if (!this.finished) this.port.postMessage(message);
  }

  private done(): void {
    if (this.finished) return;
    this.finished = true;
    this.port.close();
    this.onDone();
    this.wakeWriter?.();
  }
}

export class StreamDownloads {
  private readonly registration: ServiceWorkerRegistration;
  private running = 0;
  private keepAlive: ReturnType<typeof setInterval> | undefined;

  private constructor(registration: ServiceWorkerRegistration) {
    this.registration = registration;
  }

  /** Registers the worker; null if this browser can't stream downloads (use a Blob then). */
  static async setup(): Promise<StreamDownloads | null> {
    if (!canStreamDownloads()) return null;
    try {
      const registration = await navigator.serviceWorker.register(appUrl(WORKER), {
        scope: appUrl(SCOPE),
      });
      return (await activeWorker(registration)) ? new StreamDownloads(registration) : null;
    } catch {
      return null; // e.g. Firefox private windows, or service workers blocked by policy
    }
  }

  /**
   * Unregisters the worker (cover mode's Lock, M13), so nothing of the app stays in the browser.
   * A download still running through it is cut off.
   */
  static async unregister(): Promise<void> {
    if (!('serviceWorker' in navigator)) return;
    const registration = await navigator.serviceWorker.getRegistration(appUrl(SCOPE));
    await registration?.unregister();
  }

  /**
   * Starts a browser download of `meta.size` bytes named after `meta.name` and returns the sink
   * that feeds it, or null if the browser never requested it (the caller then uses a Blob).
   */
  async open(meta: FileMeta): Promise<DownloadSink | null> {
    const worker = await activeWorker(this.registration);
    if (!worker) return null;
    const id = base64urlEncode(randomBytes(18));
    const channel = new MessageChannel();
    const iframe = h('iframe', { hidden: '', title: '', src: appUrl(`${SCOPE}${id}`) });
    const sink = new PortSink(channel.port1, () => {
      setTimeout(() => iframe.remove(), IFRAME_LINGER_MS);
      this.track(-1);
    });
    this.track(+1);
    worker.postMessage(
      {
        type: 'download',
        id,
        name: safeFileName(meta.name),
        size: meta.size,
      } satisfies StartDownload,
      [channel.port2],
    );
    // Only once the worker knows the id: a fetch can overtake the message that announced it.
    if (
      await within(
        sink.ready.then(() => true),
        START_TIMEOUT_MS,
        false,
      )
    ) {
      document.body.append(iframe);
      if (await within(sink.started, START_TIMEOUT_MS, false)) return sink;
    }
    await sink.abort();
    iframe.remove();
    return null;
  }

  /** Pings the worker while any download runs, so the browser doesn't stop it mid-stream. */
  private track(delta: number): void {
    this.running += delta;
    if (this.running > 0 && !this.keepAlive) {
      this.keepAlive = setInterval(() => {
        this.registration.active?.postMessage({ type: 'ping' } satisfies WorkerMessage);
      }, KEEP_ALIVE_MS);
    } else if (this.running === 0 && this.keepAlive) {
      clearInterval(this.keepAlive);
      this.keepAlive = undefined;
    }
  }
}
