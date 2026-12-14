/**
 * The cover cookie (M13). With DD_COVER=on, a session that opens a drop with files, or a valid key
 * check, also sets it; the app's own files are then served to that browser, and to no other.
 *
 * On an HTTPS page, which every real install is, it is `__Host-sid`: Secure, HttpOnly,
 * SameSite=Strict, for the whole site. WebKit stores no Secure cookie from a plain-HTTP page, even
 * on 127.0.0.1, where the dev server and the e2e modes without nginx run (and the browser still
 * counts as a secure context for WebCrypto). So a page whose Origin is plain HTTP gets the same
 * token as `sid`, without Secure. The token is signed either way; the name only says which
 * cookie rules applied.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { COVER_SETTINGS_META, type PublicConfig } from '../../shared/contract.ts';
import { base64urlEncode } from '../../shared/encoding.ts';
import type { CoverPasses } from '../domain/cover-pass.ts';

const NAME = 'sid';
const SECURE_NAME = `__Host-${NAME}`;

/** Whether the page that sent `req` was served over plain HTTP (only ever a local one). */
function fromPlainHttpPage(req: IncomingMessage): boolean {
  const origin = req.headers.origin;
  return typeof origin === 'string' && origin.startsWith('http://');
}

/** Adds the cover cookie, with a new pass, to the response. */
export function setCoverCookie(
  req: IncomingMessage,
  res: ServerResponse,
  passes: CoverPasses,
): void {
  const { token, maxAgeSeconds } = passes.issue();
  const common = `Path=/; Max-Age=${maxAgeSeconds}; HttpOnly; SameSite=Strict`;
  res.setHeader(
    'Set-Cookie',
    fromPlainHttpPage(req)
      ? `${NAME}=${token}; ${common}`
      : `${SECURE_NAME}=${token}; ${common}; Secure`,
  );
}

/** Whether the request carries a cover cookie with a valid pass. */
export function hasCoverPass(req: IncomingMessage, passes: CoverPasses): boolean {
  const header = req.headers.cookie;
  if (typeof header !== 'string' || header.length > 4096) return false;
  for (const pair of header.split(';')) {
    const at = pair.indexOf('=');
    if (at < 0) continue;
    const name = pair.slice(0, at).trim();
    if ((name === SECURE_NAME || name === NAME) && passes.valid(pair.slice(at + 1).trim())) {
      return true;
    }
  }
  return false;
}

/**
 * Thrown in cover mode (M14) where a request lacks what its route needs to be asked at all (a
 * ticket, a key): it gets what an unknown path gets, so a URL replayed from a proxy's log, without
 * the request's headers, finds a 404 like any other.
 */
export class UnknownPath extends Error {
  override readonly name = 'UnknownPath';
}

/** The settings element as the cover's page holds it: empty, for the server to fill. */
const EMPTY_SETTINGS = new RegExp(`<meta name="${COVER_SETTINGS_META}" content="" ?/?>`);

/**
 * The cover's page (web/cover/index.html) with the public config in its settings element, as
 * base64url-encoded JSON (M14): what the page needs, with no route of its own to find.
 */
export function renderCoverPage(html: string, config: PublicConfig): string {
  if (!EMPTY_SETTINGS.test(html)) throw new Error('the cover page has no empty settings element');
  const content = base64urlEncode(new TextEncoder().encode(JSON.stringify(config)));
  return html.replace(
    EMPTY_SETTINGS,
    `<meta name="${COVER_SETTINGS_META}" content="${content}" />`,
  );
}
