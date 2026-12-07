import { mkdtemp, rm } from 'node:fs/promises';
import { request as httpRequest, type IncomingHttpHeaders } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Config } from '../../server/config.ts';
import { type RunningServer, startServer } from '../../server/http/server.ts';
import { createLogger, type Logger } from '../../server/lib/logger.ts';

export interface TestServer extends RunningServer {
  readonly dataDir: string;
  /** Every log line the server wrote, parsed. */
  readonly logs: Record<string, unknown>[];
}

/** Starts a real server on an ephemeral port with a throwaway data dir. */
export async function startTestServer(overrides: Partial<Config> = {}): Promise<TestServer> {
  const dataDir = await mkdtemp(join(tmpdir(), 'dead-drop-test-'));
  const logs: Record<string, unknown>[] = [];
  const logger: Logger = createLogger((line) => logs.push(JSON.parse(line)), 'debug');
  const config: Config = {
    host: '127.0.0.1',
    port: 0,
    dataDir,
    webDir: join(dataDir, 'web'),
    ...overrides,
  };
  const running = await startServer({ config, logger, version: '0.0.0-test' });
  return {
    ...running,
    dataDir,
    logs,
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
    req.end();
  });
}
