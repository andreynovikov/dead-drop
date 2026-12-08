/**
 * Download service worker: turns plaintext chunks streamed from the page into a file download,
 * so a large file never has to fit in memory (decision 16). The protocol is in sw-protocol.ts.
 * The worker never sees keys or ciphertext, makes no requests and caches nothing. Its scope is
 * DOWNLOAD_SCOPE, so it never sees the app's own requests either.
 *
 * Design notes (after reviewing Send's and StreamSaver.js's service-worker downloads): the
 * response body is pull-driven (one chunk buffered), so backpressure reaches the page; a
 * cancelled browser download cancels the body and is reported to the page; the page pings the
 * worker while a download runs, because an idle worker may be stopped mid-stream.
 */
import { contentDisposition } from './core/filename.ts';
import type { PageMessage, StartDownload, WorkerMessage, WorkerReply } from './sw-protocol.ts';

declare const self: ServiceWorkerGlobalScope;

interface Pending {
  readonly start: StartDownload;
  readonly port: MessagePort;
  readonly body: ReadableStream<Uint8Array>;
}

/** Downloads announced by the page whose URL the browser hasn't requested yet. */
const pending = new Map<string, Pending>();
/** Resolves a download's announce() once the browser requested its URL. */
const started = new Map<string, () => void>();

/** How long the browser has to request the URL after the page announced the download. */
const START_TIMEOUT_MS = 30_000;

const reply = (port: MessagePort, message: WorkerReply): void => port.postMessage(message);

self.addEventListener('install', () => {
  void self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('message', (event) => {
  const message = event.data as WorkerMessage | null;
  if (message?.type !== 'download') return; // a ping: receiving it was the point
  const port = event.ports[0];
  if (!port || typeof message.id !== 'string' || pending.has(message.id)) return;
  event.waitUntil(announce(message, port));
});

/** Sets up the body for one download; resolves once the browser requested it (or gave up). */
function announce(start: StartDownload, port: MessagePort): Promise<void> {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let wake: (() => void) | undefined;
  const settle = (): void => {
    wake?.();
    wake = undefined;
  };
  const finish = (): void => {
    pending.delete(start.id);
    port.close();
  };

  const body = new ReadableStream<Uint8Array>(
    {
      start(c) {
        controller = c;
      },
      // One chunk at a time: the next pull happens only once the browser took the last one.
      pull: () =>
        new Promise<void>((resolve) => {
          wake = resolve;
          reply(port, { type: 'pull' });
        }),
      cancel() {
        reply(port, { type: 'cancel' });
        settle();
        finish();
      },
    },
    { highWaterMark: 1 },
  );

  port.onmessage = (event: MessageEvent<PageMessage>) => {
    const message = event.data;
    if (message.type === 'chunk') {
      controller.enqueue(message.bytes);
      settle();
    } else if (message.type === 'end') {
      controller.close();
      settle();
      finish();
    } else {
      // The page failed (network, tampering): fail the download, so no partial file is kept.
      controller.error(new Error('download failed'));
      settle();
      finish();
    }
  };

  pending.set(start.id, { start, port, body });
  reply(port, { type: 'ready' });
  return new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      started.delete(start.id);
      if (pending.get(start.id)?.port === port) {
        controller.error(new Error('never requested'));
        finish();
      }
      resolve();
    }, START_TIMEOUT_MS);
    started.set(start.id, () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

self.addEventListener('fetch', (event) => {
  // The scope is <app root>/_download/ wherever the app is mounted (DD_BASE_PATH).
  const scope = new URL(self.registration.scope);
  const url = new URL(event.request.url);
  if (url.origin !== scope.origin || !url.pathname.startsWith(scope.pathname)) return;
  const id = url.pathname.slice(scope.pathname.length);
  const download = pending.get(id);
  if (!download || event.request.method !== 'GET') {
    event.respondWith(
      new Response('Not found', { status: 404, headers: { 'Cache-Control': 'no-store' } }),
    );
    return;
  }
  // Single use: a second request for the same URL finds nothing.
  pending.delete(id);
  started.get(id)?.();
  started.delete(id);
  let response: Response;
  try {
    response = new Response(download.body, {
      headers: {
        // The uploader chose the stored type; a download needs none, and must not be sniffed.
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': contentDisposition(download.start.name),
        'Content-Length': String(download.start.size),
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; sandbox",
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
      },
    });
  } catch {
    // Answer here rather than let the request fall through to the server, and tell the page
    // before anything is written, so it never believes a file was saved.
    reply(download.port, { type: 'failed' });
    void download.body.cancel();
    event.respondWith(
      new Response('Download failed', { status: 500, headers: { 'Cache-Control': 'no-store' } }),
    );
    return;
  }
  event.respondWith(response);
  reply(download.port, { type: 'started' });
});
