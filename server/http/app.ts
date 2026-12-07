import type { IncomingMessage, ServerResponse } from 'node:http';
import { API_PREFIX, HEALTH_PATH, type HealthResponse } from '../../shared/contract.ts';
import type { Config } from '../config.ts';
import type { Logger } from '../lib/logger.ts';
import { applySecurityHeaders } from './headers.ts';
import { sendError, sendJson } from './respond.ts';
import { serveStatic } from './static.ts';

export interface AppDeps {
  readonly config: Config;
  readonly logger: Logger;
  readonly version: string;
}

export type RequestHandler = (req: IncomingMessage, res: ServerResponse) => void;

export function createRequestHandler(deps: AppDeps): RequestHandler {
  return (req, res) => {
    handle(deps, req, res).catch((err: unknown) => {
      deps.logger.error('http.unhandled', { error: err instanceof Error ? err.name : 'unknown' });
      if (!res.headersSent) {
        sendError(res, 500, 'INTERNAL', 'Internal server error');
      } else {
        res.destroy();
      }
    });
  };
}

async function handle(deps: AppDeps, req: IncomingMessage, res: ServerResponse): Promise<void> {
  applySecurityHeaders(res);
  // Only the path matters; never trust or log the Host header.
  const pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
  const method = req.method ?? 'GET';

  if (pathname === HEALTH_PATH) {
    if (method !== 'GET' && method !== 'HEAD') return methodNotAllowed(res, 'GET, HEAD');
    const body: HealthResponse = { ok: true, version: deps.version };
    return sendJson(res, 200, body);
  }

  if (pathname === API_PREFIX || pathname.startsWith(`${API_PREFIX}/`)) {
    return sendError(res, 404, 'NOT_FOUND', 'Unknown API endpoint');
  }

  if (method !== 'GET' && method !== 'HEAD') return methodNotAllowed(res, 'GET, HEAD');
  if (await serveStatic(deps.config.webDir, pathname, req, res)) return;
  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Not found');
}

function methodNotAllowed(res: ServerResponse, allow: string): void {
  res.setHeader('Allow', allow);
  sendError(res, 405, 'METHOD_NOT_ALLOWED', 'Method not allowed');
}
