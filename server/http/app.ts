import type { IncomingMessage, ServerResponse } from 'node:http';
import { API_PREFIX, HEALTH_PATH, type HealthResponse } from '../../shared/contract.ts';
import { ApiError } from '../domain/errors.ts';
import type { Services } from '../domain/services.ts';
import { buildBlockList, clientIp } from '../lib/ip.ts';
import { createApiRouter } from './api.ts';
import { matchBasePath } from './base-path.ts';
import { applySecurityHeaders } from './headers.ts';
import { canonicalPath } from './request-target.ts';
import { sendApiError, sendError, sendJson } from './respond.ts';
import { serveStatic } from './static.ts';

/** Settles when the handler is done with the request (it never rejects). */
export type RequestHandler = (req: IncomingMessage, res: ServerResponse) => Promise<void>;

export function createRequestHandler(services: Services): RequestHandler {
  const trustedProxies = buildBlockList(services.config.trustedProxies);
  const api = createApiRouter(services);
  const { basePath } = services.config;

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    applySecurityHeaders(res);
    // Only the path matters; never trust or log the Host header.
    const requestPath = canonicalPath(req.url ?? '');
    if (requestPath === null) return sendError(res, 'BAD_REQUEST', 'Malformed request path');
    const method = req.method ?? 'GET';

    // Everything the app serves lives below DD_BASE_PATH; from here on, paths are relative to it.
    const place = matchBasePath(basePath, requestPath);
    if (place.kind === 'outside') return notFound(res);
    if (place.kind === 'base') {
      if (method !== 'GET' && method !== 'HEAD') return methodNotAllowed(res, 'GET, HEAD');
      // A fixed target: nothing from the request (query, Host) goes into the Location.
      res.writeHead(301, { Location: `${basePath}/`, 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Moved');
      return;
    }
    const pathname = place.path;

    if (pathname === HEALTH_PATH) {
      if (method !== 'GET' && method !== 'HEAD') return methodNotAllowed(res, 'GET, HEAD');
      const body: HealthResponse = { ok: true, version: services.version };
      return sendJson(res, 200, body);
    }

    if (pathname === API_PREFIX || pathname.startsWith(`${API_PREFIX}/`)) {
      const match = api.match(method, pathname);
      if (match.kind === 'not-found') return sendError(res, 'NOT_FOUND', 'Unknown API endpoint');
      if (match.kind === 'method-not-allowed') return methodNotAllowed(res, match.allow);
      const ip = clientIp(req.socket.remoteAddress, req.headers['x-real-ip'], trustedProxies);
      try {
        await match.handler({ req, res, params: match.params, ip });
      } catch (err) {
        if (err instanceof ApiError) return sendApiError(res, err);
        throw err;
      }
      return;
    }

    if (method !== 'GET' && method !== 'HEAD') return methodNotAllowed(res, 'GET, HEAD');
    if (await serveStatic(services.config.webDir, pathname, req, res)) return;
    notFound(res);
  };

  return (req, res) =>
    handle(req, res).catch((err: unknown) => {
      services.logger.error('http.unhandled', {
        error: err instanceof Error ? err.name : 'unknown',
      });
      if (!res.headersSent) sendError(res, 'INTERNAL', 'Internal server error');
      else res.destroy();
    });
}

function notFound(res: ServerResponse): void {
  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Not found');
}

function methodNotAllowed(res: ServerResponse, allow: string): void {
  res.setHeader('Allow', allow);
  sendError(res, 'METHOD_NOT_ALLOWED', 'Method not allowed');
}
