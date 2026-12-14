/**
 * What the cover page (M13) does with a picture of ours, once it has read one: a drop picture
 * opens its drop's session (KDF and proof of work in parallel, as `DropSession.open` does), and a
 * key picture checks its key. Either lets the browser in only if the drop has files or the key is
 * valid: the server then sets the cover cookie. Anything else, an empty or vanished drop or a dead
 * key, is a miss (null), and the page shows what it shows for any picture.
 *
 * It speaks cover mode's dialect (COVER_API, M14), with the config the page carries. It doesn't
 * use web/src/core/api.ts, whose key check spells the key's prefix out. No DOM: the integration
 * tests drive it in Node.
 */
import {
  COVER_API,
  type KeyCheckResponse,
  type PowChallenge,
  type PublicConfig,
  type SessionRequest,
  type SessionResponse,
} from '../../../shared/contract.ts';
import { base64urlDecode, base64urlEncode } from '../../../shared/encoding.ts';
import type { PictureBits } from '../../../shared/picture.ts';
import { codePassword } from '../core/password.ts';
import type { PowSolver } from '../core/pow.ts';
import type { CoverEntry } from './handoff.ts';
import { keyPrefix } from './hidden.ts';
import { lookupKeys } from './lookup.ts';

/** No answer the page can use: no network, a rate limit, a 5xx, a reply it can't read. */
export class CoverRequestFailed extends Error {
  override readonly name = 'CoverRequestFailed';
  /** HTTP status; 0 when no response arrived. */
  readonly status: number;

  constructor(status: number) {
    super(status === 0 ? 'no response' : `status ${status}`);
    this.status = status;
  }
}

/** Codes of a key check that mean the key itself is no good: a miss, not a failure. */
const DEAD_KEY: ReadonlySet<string> = new Set([
  'KEY_REQUIRED',
  'KEY_INVALID',
  'KEY_EXPIRED',
  'UPLOADS_DISABLED',
]);

export type Fetch = (input: string, init: RequestInit) => Promise<Response>;

export interface OpenOptions {
  /** The site's root, where the API lives: `https://example.org/`. */
  readonly root: string;
  /** The public config, from the page's settings element (settings.ts). */
  readonly config: PublicConfig;
  readonly solvePow: PowSolver;
  readonly fetch?: Fetch;
  readonly signal?: AbortSignal;
}

interface Reply {
  readonly status: number;
  readonly body: unknown;
}

async function call(
  options: OpenOptions,
  method: string,
  path: string,
  headers: Record<string, string>,
  json?: unknown,
): Promise<Reply> {
  const fetchFn = options.fetch ?? ((input, init) => fetch(input, init));
  const url = `${options.root.replace(/\/+$/, '')}${path}`;
  let response: Response;
  let text: string;
  try {
    response = await fetchFn(url, {
      method,
      headers: json === undefined ? headers : { ...headers, 'content-type': 'application/json' },
      ...(json !== undefined && { body: JSON.stringify(json) }),
      ...(options.signal && { signal: options.signal }),
    });
    text = await response.text();
  } catch {
    if (options.signal?.aborted) throw options.signal.reason;
    throw new CoverRequestFailed(0);
  }
  try {
    return { status: response.status, body: JSON.parse(text) as unknown };
  } catch {
    throw new CoverRequestFailed(response.status);
  }
}

async function ok<T>(reply: Promise<Reply>): Promise<T> {
  const { status, body } = await reply;
  if (status !== 200) throw new CoverRequestFailed(status);
  return body as T;
}

function errorCode(body: unknown): string {
  if (typeof body !== 'object' || body === null || !('error' in body)) return '';
  const error = body.error;
  if (typeof error !== 'object' || error === null || !('code' in error)) return '';
  return typeof error.code === 'string' ? error.code : '';
}

const { routes, keyHeader } = COVER_API;

async function openDrop(options: OpenOptions, code: string): Promise<CoverEntry | null> {
  const password = codePassword(code);
  if (password === null) return null;
  const settings = options.config;
  const [passwordKeys, pow] = await Promise.all([
    lookupKeys(password, {
      iterations: settings.kdf.iterations,
      salt: base64urlDecode(settings.kdf.salt),
    }),
    ok<PowChallenge>(call(options, 'POST', routes.pow, {}, {})).then(async (challenge) => ({
      token: challenge.token,
      nonce: await options.solvePow(challenge.token, challenge.difficulty, options.signal),
    })),
  ]);
  const request: SessionRequest = { lookupId: passwordKeys.lookupId, pow };
  const session = await ok<SessionResponse>(call(options, 'POST', routes.session, {}, request));
  // The same rule as the server's for the cookie: a claimed burn file is as good as gone.
  if (!session.files.some((file) => !file.claimed)) return null;
  return { kind: 'drop', config: settings, keys: passwordKeys, session };
}

async function checkKey(options: OpenOptions, bytes: Uint8Array): Promise<CoverEntry | null> {
  const key = keyPrefix() + base64urlEncode(bytes);
  const reply = await call(options, 'POST', routes.keyCheck, { [keyHeader]: key });
  if (reply.status !== 200) {
    if (DEAD_KEY.has(errorCode(reply.body))) return null;
    throw new CoverRequestFailed(reply.status);
  }
  return { kind: 'key', config: options.config, key, check: reply.body as KeyCheckResponse };
}

/**
 * Opens what a picture of ours holds: the app's entry when the browser was let in, null for a
 * miss. Throws `CoverRequestFailed` (or the signal's reason) when it couldn't tell.
 */
export function openPicture(bits: PictureBits, options: OpenOptions): Promise<CoverEntry | null> {
  return bits.kind === 'drop' ? openDrop(options, bits.code) : checkKey(options, bits.key);
}
