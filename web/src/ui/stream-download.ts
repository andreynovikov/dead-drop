/**
 * Page side of the download service worker (web/src/sw.ts, protocol in web/src/sw-protocol.ts):
 * registers the worker, announces each download to it over a MessageChannel, starts the download
 * with a hidden iframe, then feeds it decrypted chunks as the browser asks for them.
 */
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
import { appUrl } from './base.ts';
import { h } from './dom.ts';

const ACTIVATE_TIMEOUT_MS = 10_000;
/** How long the worker, then the browser, may take to start a download before we use a Blob. */
const START_TIMEOUT_MS = 10_000;
/** Browsers stop an idle service worker after about 30 s; a message resets that clock. */
const KEEP_ALIVE_MS = 10_000;
/** Some browsers cancel a download whose iframe is removed too early. */
const IFRAME_LINGER_MS = 60_000;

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

const cancelled = (): DOMException => new DOMException('The download was cancelled', 'AbortError');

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

/** Streams one download through the worker: each write waits until the browser wants more. */
class PortSink implements DownloadSink {
  /** The worker registered the download (its URL may be requested now). */
  readonly ready: Promise<void>;
  /** The browser requested the download URL. */
  readonly started: Promise<void>;
  private readonly port: MessagePort;
  private readonly onDone: () => void;
  private credits = 0;
  private cancelledByUser = false;
  private finished = false;
  private wakeWriter: (() => void) | undefined;

  constructor(port: MessagePort, onDone: () => void) {
    this.port = port;
    this.onDone = onDone;
    let isReady!: () => void;
    let isStarted!: () => void;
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
        isStarted();
      } else if (reply.type === 'pull') {
        this.credits++;
      } else {
        this.cancelledByUser = true;
        this.done();
      }
      this.wakeWriter?.();
    };
  }

  async write(plaintext: Uint8Array): Promise<void> {
    while (this.credits === 0 && !this.cancelledByUser) {
      await new Promise<void>((resolve) => {
        this.wakeWriter = resolve;
      });
      this.wakeWriter = undefined;
    }
    if (this.cancelledByUser) throw cancelled();
    this.credits--;
    this.post({ type: 'chunk', bytes: plaintext });
  }

  async close(): Promise<void> {
    if (this.cancelledByUser) throw cancelled();
    this.post({ type: 'end' });
    this.done();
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
      const registration = await navigator.serviceWorker.register(appUrl(SW_URL), {
        scope: appUrl(DOWNLOAD_SCOPE),
      });
      return (await activeWorker(registration)) ? new StreamDownloads(registration) : null;
    } catch {
      return null; // e.g. Firefox private windows, or service workers blocked by policy
    }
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
    const iframe = h('iframe', { hidden: '', title: '', src: appUrl(`${DOWNLOAD_SCOPE}${id}`) });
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
      if (
        await within(
          sink.started.then(() => true),
          START_TIMEOUT_MS,
          false,
        )
      )
        return sink;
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
