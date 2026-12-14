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
