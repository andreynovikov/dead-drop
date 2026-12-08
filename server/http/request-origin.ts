import type { IncomingMessage } from 'node:http';

/**
 * Whether a browser sent this request on behalf of a page of another site or origin (REVIEW.md L2).
 * Such a page can't read our answers, but without this check it could still spend the visitor's
 * rate-limit budgets with no-CORS requests. `Sec-Fetch-Site` decides where the browser sends it;
 * older browsers send `Origin` on every POST, which must then name our own host. Requests from
 * outside a browser carry neither and pass: they could set both anyway.
 */
export function isCrossSite(req: IncomingMessage): boolean {
  const site = req.headers['sec-fetch-site'];
  if (site !== undefined) return site !== 'same-origin' && site !== 'none';
  const origin = req.headers.origin;
  if (origin === undefined) return false;
  return hostnameOf(origin) === undefined || hostnameOf(origin) !== hostOf(req.headers.host);
}

/** The hostname of an origin (`null` from sandboxed frames and files has none). */
function hostnameOf(origin: string): string | undefined {
  try {
    return new URL(origin).hostname || undefined;
  } catch {
    return undefined;
  }
}

/**
 * The hostname of a Host header, without its port: nginx passes `$host`, which drops the port,
 * while `Origin` keeps a non-default one. A page on another port of the same host is same-site,
 * which `Sec-Fetch-Site` reports in every browser recent enough to matter.
 */
function hostOf(host: string | undefined): string | undefined {
  return host === undefined ? undefined : hostnameOf(`http://${host}`);
}
