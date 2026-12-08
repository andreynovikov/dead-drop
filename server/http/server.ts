import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Services } from '../domain/services.ts';
import { createRequestHandler } from './app.ts';

/**
 * How long a stopping server lets requests in flight finish before it cuts their connections.
 * Under Docker's default 10 s stop timeout. Quick requests (a publish, a claim, a delete) finish;
 * a slow chunk upload is cut, and its upload is lost anyway: upload sessions live in memory.
 */
export const SHUTDOWN_GRACE_MS = 8_000;
/**
 * How long an idle kept-alive connection stays open (Node's default, pinned). A proxy that keeps
 * its connections to the app longer may send a request on one the app has just closed, and
 * nginx answers that with a 502 it can't retry for a POST or a streamed PUT. So proxies must
 * close idle connections sooner: the shipped nginx configs use `keepalive_timeout 4s`.
 */
export const KEEP_ALIVE_TIMEOUT_MS = 5_000;
/**
 * A connection with a request in progress is cut after this long without a byte moving either
 * way: a stalled client, or one that reads a download a few bytes at a time. There's no limit on a
 * request's total time, so a chunk on a slow but steady link always arrives (review M4: a total
 * of 5 minutes cut every chunk below ~335 kbit/s, as the page sends three at once).
 */
export const IDLE_TIMEOUT_MS = 120_000;
/** While stopping, keep-alive connections are closed as soon as they go idle. */
const IDLE_SWEEP_MS = 100;

export interface RunningServer {
  readonly server: Server;
  /** Origin with the actual bound port, e.g. http://127.0.0.1:41234 */
  readonly url: string;
  /** Where the app's page is: `url` plus DD_BASE_PATH and a slash, e.g. http://127.0.0.1:41234/drop/ */
  readonly appUrl: string;
  /**
   * Stops accepting connections and lets requests in flight finish, for up to `graceMs`; then it
   * cuts the connections that are left. Resolves once every request handler has returned, so
   * nothing is still writing when the caller flushes and exits.
   */
  close(graceMs?: number): Promise<void>;
}

export interface ServerOptions {
  /** Overrides IDLE_TIMEOUT_MS (tests). */
  readonly idleTimeoutMs?: number;
  /**
   * How often Node checks requests against their header and total-time limits (30 s by default).
   * Tests shorten it so a total-time limit, if one came back, would cut their slow requests.
   */
  readonly checkIntervalMs?: number;
}

export async function startServer(
  services: Services,
  options: ServerOptions = {},
): Promise<RunningServer> {
  const handle = createRequestHandler(services);
  const handlers = new Set<Promise<void>>();
  let stopping = false;
  const serverOptions =
    options.checkIntervalMs === undefined
      ? {}
      : { connectionsCheckingInterval: options.checkIntervalMs };
  const server = createServer(serverOptions, (req, res) => {
    // A request that arrives on a kept-alive connection while stopping is served, then closed.
    if (stopping) res.setHeader('Connection', 'close');
    const done = handle(req, res);
    handlers.add(done);
    void done.finally(() => handlers.delete(done));
  });
  // Slow-loris protection for headers; after them only inactivity counts, never total time.
  server.headersTimeout = 20_000;
  server.requestTimeout = 0;
  server.timeout = options.idleTimeoutMs ?? IDLE_TIMEOUT_MS;
  server.keepAliveTimeout = KEEP_ALIVE_TIMEOUT_MS;

  const { host, port } = services.config;
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });

  const { address, port: boundPort } = server.address() as AddressInfo;
  const urlHost = address.includes(':') ? `[${address}]` : address;
  return {
    server,
    url: `http://${urlHost}:${boundPort}`,
    appUrl: `http://${urlHost}:${boundPort}${services.config.basePath}/`,
    close: async (graceMs = SHUTDOWN_GRACE_MS) => {
      stopping = true;
      const closed = new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
      // Node keeps serving a kept-alive connection after close(): close each one once it's idle.
      server.closeIdleConnections();
      const sweep = setInterval(() => server.closeIdleConnections(), IDLE_SWEEP_MS);
      const deadline = setTimeout(() => {
        services.logger.warn('server.shutdown_cut', { requests: handlers.size });
        server.closeAllConnections();
      }, graceMs);
      try {
        await closed;
        // A handler whose connection was cut still runs to its end (e.g. a publish's rename).
        await Promise.all(handlers);
      } finally {
        clearInterval(sweep);
        clearTimeout(deadline);
      }
    },
  };
}
