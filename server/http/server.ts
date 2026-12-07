import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Services } from '../domain/services.ts';
import { createRequestHandler } from './app.ts';

export interface RunningServer {
  readonly server: Server;
  /** Base URL with the actual bound port, e.g. http://127.0.0.1:41234 */
  readonly url: string;
  close(): Promise<void>;
}

export async function startServer(services: Services): Promise<RunningServer> {
  const server = createServer(createRequestHandler(services));
  // Slow-loris protection for headers. Bodies are at most one 4 MiB chunk, which takes ~130 s at
  // 256 kbit/s, so a whole request may take up to 5 minutes.
  server.headersTimeout = 20_000;
  server.requestTimeout = 300_000;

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
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
        server.closeIdleConnections();
      }),
  };
}
