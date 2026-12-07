import { mkdtemp, rm } from 'node:fs/promises';
import { request as httpRequest, type IncomingHttpHeaders } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type Env, loadConfig } from '../../server/config.ts';
import { createServices, type Services } from '../../server/domain/services.ts';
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
}

export interface TestServerOptions {
  /** DD_* overrides, parsed by the real config loader. */
  readonly env?: Env;
  readonly clock?: Clock;
  /** Runs after the temp data dir exists and before the server starts (seed fixtures here). */
  readonly setup?: (dataDir: string) => Promise<void>;
}

/** Real server on an ephemeral port with a throwaway data dir and fast test defaults. */
export async function startTestServer(options: TestServerOptions = {}): Promise<TestServer> {
  const dataDir = await mkdtemp(join(tmpdir(), 'dead-drop-test-'));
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
  });
  const running = await startServer(services);
  return {
    ...running,
    dataDir,
    services,
    logs,
    logText: () => logs.map((l) => JSON.stringify(l)).join('\n'),
    close: async () => {
      await running.close();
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
  body?: string,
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
