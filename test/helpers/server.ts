import { mkdtemp, rm } from 'node:fs/promises';
import { request as httpRequest, type IncomingHttpHeaders } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Env, loadConfig } from '../../server/config.ts';
import { createServices, type Services } from '../../server/domain/services.ts';
import type { StatDisk } from '../../server/domain/uploads.ts';
import { type RunningServer, startServer } from '../../server/http/server.ts';
import type { Clock } from '../../server/lib/clock.ts';
import { createLogger, type Logger } from '../../server/lib/logger.ts';

export interface TestServer extends RunningServer {
  readonly dataDir: string;
  readonly services: Services;
  /** Every log line the server wrote, parsed. */
  readonly logs: Record<string, unknown>[];
  /** All log output as one string, for "never logs X" assertions. */
  logText(): string;
  /**
   * Stops the server as SIGTERM does (requests in flight get `graceMs`), but keeps the data dir
   * (to restart on it with `dataDir`).
   */
  stop(graceMs?: number): Promise<void>;
}

export interface TestServerOptions {
  /** DD_* overrides, parsed by the real config loader. */
  readonly env?: Env;
  readonly clock?: Clock;
  /** Runs after the temp data dir exists and before the server starts (seed fixtures here). */
  readonly setup?: (dataDir: string) => Promise<void>;
  /** keys.json poll interval; fast by default so tests don't wait on hot reload. */
  readonly keysPollMs?: number;
  /** Free-space source; defaults to plenty of space so tests don't depend on the real disk. */
  readonly statDisk?: StatDisk;
  readonly diskRecheckBytes?: number;
  /** Sweeper interval; by default far beyond any test, so tests run the sweeper explicitly. */
  readonly sweepIntervalMs?: number;
  /** Start on an existing data dir (a restart) instead of a fresh one. */
  readonly dataDir?: string;
  /** How long a request may go without a byte moving (IDLE_TIMEOUT_MS by default). */
  readonly idleTimeoutMs?: number;
  /** How often Node checks request deadlines (30 s by default). */
  readonly checkIntervalMs?: number;
}

/** 1 TiB free out of 2: never the limiting factor unless a test says so. */
export const plentyOfDisk: StatDisk = async () => ({ free: 2 ** 40, total: 2 ** 41 });

/** Real server on an ephemeral port with a throwaway data dir and fast test defaults. */
export async function startTestServer(options: TestServerOptions = {}): Promise<TestServer> {
  if (options.dataDir) return launch(options.dataDir, options);
  const dataDir = await mkdtemp(join(tmpdir(), 'dead-drop-test-'));
  try {
    return await launch(dataDir, options);
  } catch (err) {
    // A server that refuses to start (that may be the point of the test) leaves no temp dir.
    await rm(dataDir, { recursive: true, force: true });
    throw err;
  }
}

async function launch(dataDir: string, options: TestServerOptions): Promise<TestServer> {
  await options.setup?.(dataDir);
  const config = loadConfig({
    DD_HOST: '127.0.0.1',
    DD_PORT: '0',
    DD_DATA_DIR: dataDir,
    DD_WEB_DIR: join(dataDir, 'web'),
    DD_KDF_ITERATIONS: '100000',
    DD_POW_DIFFICULTY: '8',
    ...options.env,
  });
  const logs: Record<string, unknown>[] = [];
  const logger: Logger = createLogger((line) => logs.push(JSON.parse(line)), 'debug');
  const services = await createServices({
    config,
    logger,
    clock: options.clock ?? { now: () => Date.now() },
    version: '0.0.0-test',
    keysPollMs: options.keysPollMs ?? 50,
    statDisk: options.statDisk ?? plentyOfDisk,
    diskRecheckBytes: options.diskRecheckBytes,
    sweepIntervalMs: options.sweepIntervalMs ?? 3_600_000,
  });
  let running: RunningServer;
  try {
    running = await startServer(services, {
      ...(options.idleTimeoutMs === undefined ? {} : { idleTimeoutMs: options.idleTimeoutMs }),
      ...(options.checkIntervalMs === undefined
        ? {}
        : { checkIntervalMs: options.checkIntervalMs }),
    });
  } catch (err) {
    await services.close();
    throw err;
  }
  return {
    ...running,
    dataDir,
    services,
    logs,
    logText: () => logs.map((l) => JSON.stringify(l)).join('\n'),
    stop: async (graceMs) => {
      await running.close(graceMs);
      await services.close();
    },
    close: async () => {
      await running.close();
      await services.close();
      await rm(dataDir, { recursive: true, force: true });
    },
  };
}

export interface RawResponse {
  readonly status: number;
  readonly headers: IncomingHttpHeaders;
  readonly body: string;
}

/** Sends the path byte-for-byte (fetch would normalise `..` segments away). */
export function rawRequest(
  baseUrl: string,
  method: string,
  path: string,
  headers: Record<string, string> = {},
  body?: string | Uint8Array,
): Promise<RawResponse> {
  const { hostname, port } = new URL(baseUrl);
  return new Promise((resolve, reject) => {
    const req = httpRequest({ hostname, port, method, path, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () =>
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        }),
      );
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(body);
  });
}
