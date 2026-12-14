import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  API_PREFIX,
  HEALTH_PATH,
  type HealthResponse,
  STATUS_PATH,
} from '../../shared/contract.ts';
import { ApiError } from '../domain/errors.ts';
import type { Services } from '../domain/services.ts';
import { buildBlockList, clientIp, isTrustedPeer } from '../lib/ip.ts';
import { errorCode } from '../lib/logger.ts';
import { createApiRouter } from './api.ts';
import { matchBasePath } from './base-path.ts';
import { hasCoverPass } from './cover.ts';
import { applySecurityHeaders } from './headers.ts';
import { isCrossSite } from './request-origin.ts';
import { canonicalPath } from './request-target.ts';
import { sendApiError, sendError, sendJson } from './respond.ts';
import { serveStatic, staticSource } from './static.ts';
import { isLocalRequest, statusReport } from './status.ts';

/** Settles when the handler is done with the request (it never rejects). */
export type RequestHandler = (req: IncomingMessage, res: ServerResponse) => Promise<void>;

export function createRequestHandler(services: Services): RequestHandler {
  const trustedProxies = buildBlockList(services.config.trustedProxies);
  const api = createApiRouter(services);
  const { basePath, cover } = services.config;
  const page = staticSource(services.config.web);

  /**
   * Warns once each about the two ways a proxy setup fails silently (review M9). Neither line
   * names an address.
   */
  const warned = new Set<string>();
  const checkProxy = (req: IncomingMessage): void => {
    const header = req.headers['x-real-ip'] !== undefined;
    const trusted = isTrustedPeer(req.socket.remoteAddress, trustedProxies);
    const event =
      header && !trusted ? 'proxy.untrusted' : !header && trusted ? 'proxy.no_header' : '';
    if (event === '' || warned.has(event)) return;
    warned.add(event);
    services.logger.warn(event, {
      hint:
        event === 'proxy.untrusted'
          ? 'X-Real-IP from a peer outside DD_TRUSTED_PROXIES was ignored: add your proxy to it, or keep the port unreachable from outside'
          : 'a trusted peer sent no X-Real-IP: clients behind it share one set of rate limits',
    });
  };

  /** `at.route` says what the request reached, for the log line if the handler throws. */
  const handle = async (
    req: IncomingMessage,
    res: ServerResponse,
    at: { route: string },
  ): Promise<void> => {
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

    // In cover mode it would name the server, so only the machine itself asks (Docker's check).
    if (pathname === HEALTH_PATH && (!cover || isLocalRequest(req))) {
      at.route = 'health';
      if (method !== 'GET' && method !== 'HEAD') return methodNotAllowed(res, 'GET, HEAD');
      const body: HealthResponse = { ok: true, version: services.version };
      return sendJson(res, 200, body);
    }

    // For the operator, from the machine itself. Any other request finds what an unknown path
    // finds, so the route isn't even seen from outside (review M8).
    if (pathname === STATUS_PATH && isLocalRequest(req)) {
      at.route = 'status';
      if (method !== 'GET' && method !== 'HEAD') return methodNotAllowed(res, 'GET, HEAD');
      return sendJson(res, 200, await statusReport(services));
    }

    if (pathname === API_PREFIX || pathname.startsWith(`${API_PREFIX}/`)) {
      const match = api.match(method, pathname);
      if (match.kind === 'not-found') return sendError(res, 'NOT_FOUND', 'Unknown API endpoint');
      if (match.kind === 'method-not-allowed') return methodNotAllowed(res, match.allow);
      at.route = `${method} ${match.route}`;
      const ip = clientIp(req.socket.remoteAddress, req.headers['x-real-ip'], trustedProxies);
      checkProxy(req);
      try {
        // Before any handler, so before any rate limit is charged.
        if (isCrossSite(req)) throw new ApiError('BAD_REQUEST', 'Cross-site requests are refused');
        await match.handler({ req, res, params: match.params, ip });
      } catch (err) {
        if (!(err instanceof ApiError)) throw err;
        // Rate-limit refusals are counted by bucket where they happen (rate.limited).
        if (err.code !== 'RATE_LIMITED') services.refusalLog.add(err.code);
        return sendApiError(res, err);
      }
      return;
    }

    if (method !== 'GET' && method !== 'HEAD') return methodNotAllowed(res, 'GET, HEAD');
    at.route = 'static';
    // The cover's files (web/dist/cover/) are served at the root in cover mode, and nowhere else.
    const inCoverFolder = pathname.startsWith(`/${COVER_FOLDER}/`);
    if (cover) {
      const coverName = pathname === '/' ? '/index.html' : pathname;
      if (!inCoverFolder && (await serveStatic(page, `/${COVER_FOLDER}${coverName}`, req, res))) {
        return;
      }
      // The app's own files, to a browser with a pass only; anyone else finds what an unknown
      // path finds. Never its index.html: in cover mode the cover's page is the only one.
      if (
        !inCoverFolder &&
        pathname !== '/index.html' &&
        hasCoverPass(req, services.coverPasses) &&
        (await serveStatic(page, pathname, req, res, { noStore: true }))
      ) {
        return;
      }
      return notFound(res);
    }
    if (!inCoverFolder && (await serveStatic(page, pathname, req, res))) return;
    notFound(res);
  };

  return (req, res) => {
    const at = { route: 'none' };
    return handle(req, res, at).catch((err: unknown) => {
      // The route template and the errno (EIO, ENOSPC …): enough to tell failures apart, and
      // never an ID, a path or a message.
      services.logger.error('http.unhandled', { route: at.route, error: errorCode(err) });
      if (!res.headersSent) sendError(res, 'INTERNAL', 'Internal server error');
      else res.destroy();
    });
  };
}

/** The folder of web/dist that holds the cover's files (M13). */
const COVER_FOLDER = 'cover';

function notFound(res: ServerResponse): void {
  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Not found');
}

function methodNotAllowed(res: ServerResponse, allow: string): void {
  res.setHeader('Allow', allow);
  sendError(res, 'METHOD_NOT_ALLOWED', 'Method not allowed');
}
