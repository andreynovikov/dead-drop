import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  API_PREFIX,
  COVER_APP_SCRIPT,
  COVER_APP_STYLES,
  COVER_DOWNLOAD_WORKER,
  HEALTH_PATH,
  type HealthResponse,
  STATUS_PATH,
} from '../../shared/contract.ts';
import { ApiError } from '../domain/errors.ts';
import type { Services } from '../domain/services.ts';
import { buildBlockList, clientIp, isTrustedPeer } from '../lib/ip.ts';
import { errorCode } from '../lib/logger.ts';
import { createApiRouter, publicConfig } from './api.ts';
import { matchBasePath } from './base-path.ts';
import { hasCoverPass, renderCoverPage, UnknownPath } from './cover.ts';
import { applySecurityHeaders } from './headers.ts';
import { isCrossSite } from './request-origin.ts';
import { canonicalPath } from './request-target.ts';
import { sendApiError, sendError, sendJson } from './respond.ts';
import { fileOf, type StaticSource, sendStaticFile, serveStatic, staticSource } from './static.ts';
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

  /** `/healthz`: the server answers, and says which version it is. */
  const health = (req: IncomingMessage, res: ServerResponse): void => {
    const method = req.method ?? 'GET';
    if (method !== 'GET' && method !== 'HEAD') {
      methodNotAllowed(res, 'GET, HEAD');
      return;
    }
    const body: HealthResponse = { ok: true, version: services.version };
    sendJson(res, 200, body);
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

    // Docker's health check asks at the root, so it needn't know where the base path was set
    // (M18). Only the machine itself does: from outside, the root holds nothing of the app's.
    if (basePath !== '' && requestPath === HEALTH_PATH && isLocalRequest(req)) {
      at.route = 'health';
      return health(req, res);
    }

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
      return health(req, res);
    }

    // For the operator, from the machine itself. Any other request finds what an unknown path
    // finds, so the route isn't even seen from outside (review M8).
    if (pathname === STATUS_PATH && isLocalRequest(req)) {
      at.route = 'status';
      if (method !== 'GET' && method !== 'HEAD') return methodNotAllowed(res, 'GET, HEAD');
      return sendJson(res, 200, await statusReport(services));
    }

    // The API: below its prefix, or in cover mode at the site's root, among the page's files (M14).
    const match =
      cover || pathname === API_PREFIX || pathname.startsWith(`${API_PREFIX}/`)
        ? api.match(method, pathname)
        : undefined;
    if (match?.kind === 'found') {
      at.route = `${method} ${match.route}`;
      const ip = clientIp(req.socket.remoteAddress, req.headers['x-real-ip'], trustedProxies);
      checkProxy(req);
      try {
        // Before any handler, so before any rate limit is charged. The page never sends one, so in
        // cover mode it finds what an unknown path finds, as a replayed URL does (M14).
        if (isCrossSite(req)) {
          if (cover) throw new UnknownPath();
          throw new ApiError('BAD_REQUEST', 'Cross-site requests are refused');
        }
        await match.handler({ req, res, params: match.params, ip });
      } catch (err) {
        if (err instanceof UnknownPath) return notFound(res);
        if (!(err instanceof ApiError)) throw err;
        // Rate-limit refusals are counted by bucket where they happen (rate.limited).
        if (err.code !== 'RATE_LIMITED') services.refusalLog.add(err.code);
        return sendApiError(res, err);
      }
      return;
    }
    if (cover) {
      // An API path asked the wrong way, or any path asked in a way no file is, is as unknown as
      // a path that isn't there: one answer, whatever the method (M14).
      const asFile =
        match?.kind !== 'method-not-allowed' && (method === 'GET' || method === 'HEAD');
      if (!asFile) return notFound(res);
      at.route = 'static';
      return serveCovered(pathname, req, res);
    }
    if (match) {
      if (match.kind === 'not-found') return sendError(res, 'NOT_FOUND', 'Unknown API endpoint');
      return methodNotAllowed(res, match.allow);
    }

    if (method !== 'GET' && method !== 'HEAD') return methodNotAllowed(res, 'GET, HEAD');
    at.route = 'static';
    // The cover's files (web/dist/cover/) are served at the root in cover mode, and nowhere else.
    if (
      !pathname.startsWith(`/${COVER_FOLDER}/`) &&
      (await serveStatic(page, pathname, req, res))
    ) {
      return;
    }
    notFound(res);
  };

  /**
   * Cover mode's files: the cover's at the root, its page with the public config filled in, and
   * the app's own (only three of them, under neutral names, M14) to a browser with a pass. Anyone
   * else finds what an unknown path finds, and nothing answers to the app's own names.
   */
  const serveCovered = async (
    pathname: string,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> => {
    if (pathname.startsWith(`/${COVER_FOLDER}/`)) return notFound(res);
    if (pathname === '/' || pathname === '/index.html') return serveCoverPage(page, req, res);
    if (await serveStatic(page, `/${COVER_FOLDER}${pathname}`, req, res)) return;
    const appFile = COVERED_APP_FILES.get(pathname.slice(1));
    if (
      appFile !== undefined &&
      hasCoverPass(req, services.coverPasses) &&
      (await serveStatic(page, `/${appFile}`, req, res, { noStore: true }))
    ) {
      return;
    }
    notFound(res);
  };

  const serveCoverPage = async (
    source: StaticSource,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> => {
    const file = await source.find(`/${COVER_FOLDER}/index.html`);
    if (file === null) return notFound(res);
    const html = new TextDecoder().decode(await file.read());
    const filled = new TextEncoder().encode(renderCoverPage(html, publicConfig(services)));
    await sendStaticFile(fileOf('index.html', filled), req, res);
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
export const COVER_FOLDER = 'cover';

/** The app's files served in cover mode, by the names they are served under (M14). */
export const COVERED_APP_FILES: ReadonlyMap<string, string> = new Map([
  [COVER_APP_SCRIPT, 'app.js'],
  [COVER_APP_STYLES, 'styles.css'],
  [COVER_DOWNLOAD_WORKER, 'sw.js'],
]);

function notFound(res: ServerResponse): void {
  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Not found');
}

function methodNotAllowed(res: ServerResponse, allow: string): void {
  res.setHeader('Allow', allow);
  sendError(res, 'METHOD_NOT_ALLOWED', 'Method not allowed');
}
