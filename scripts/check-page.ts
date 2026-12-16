/**
 * Checks that the web page an instance serves is a release's page, unchanged (M15). The page does
 * the encryption, so a server that serves altered JavaScript gets the passwords and the files.
 *
 *   node check-page.ts <URL> [--release vX.Y.Z | --list <file>]
 *
 * <URL> is the app's address as visitors open it: https://drop.example.org/, or
 * https://example.org/drop/ under a base path. The release comes from the version the instance
 * reports at <URL>healthz, from --release, or not at all with --list, a list at hand (one rebuilt
 * from the release's tag, say). Releases list their page in dead-drop-page.sha256, and in cover
 * mode (DD_COVER=on) in dead-drop-cover.sha256; the tool fetches the one for what <URL> serves.
 *
 * It fetches what a browser loads, with a current Chrome's headers, twice: as a first visit, then
 * as a returning one (with each ETag), and compares every file with the list. It also checks a
 * few headers that could steer the genuine page, the redirect to <URL> under a base path, and that
 * port 80 redirects to it. In cover mode the app's own files answer only to the cover cookie: put
 * it in CHECK_PAGE_COOKIE (`__Host-sid=…`, copied from the browser), or they go unchecked.
 *
 * A pass shows that this page, for this request, is the release's: not that every visitor gets
 * it, nor what runs on the server (docs/INSTALL.md §7.2). Exit status: 0 when everything passes, 1
 * when something doesn't, 2 when no check could be made (never a pass).
 *
 * One file, Node's built-ins only, so Node 24 runs it alone. Besides the instance it contacts only
 * GitHub, for the list and the newest release; with --list, nothing but the instance. A proxy that
 * intercepts TLS needs its CA in NODE_EXTRA_CA_CERTS. The cookie never shows in the output.
 */
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import * as http from 'node:http';
import * as http2 from 'node:http2';
import * as https from 'node:https';
import { isIP } from 'node:net';
import type { Readable } from 'node:stream';
import * as tls from 'node:tls';
import { fileURLToPath } from 'node:url';
import * as zlib from 'node:zlib';

/** The project's repository: the only one whose releases the tool reads. */
export const REPOSITORY = 'andreynovikov/dead-drop';
const GITHUB = 'https://github.com';
/** Where GitHub sends a release asset's download. Redirects go nowhere else (but the repository). */
const ASSET_HOSTS: ReadonlySet<string> = new Set([
  'release-assets.githubusercontent.com',
  'objects.githubusercontent.com',
]);
/** As release.yml requires of a tag (without its `v`): SemVer, no build metadata. */
const VERSION = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-[0-9A-Za-z.-]+)?$/;
/** No body, raw or decoded, may be larger: the page is a few hundred KB. */
export const MAX_BODY = 8 * 1024 * 1024;

// ─── The page ────────────────────────────────────────────────────────────────────────────────

type Destination = 'document' | 'style' | 'script' | 'image' | 'worker' | 'serviceworker';

export interface PageFile {
  /** Its path under the app's root R (index.html is R itself). */
  readonly name: string;
  readonly dest: Destination;
  /** Whether a Content-Security-Policy must come with it: the page and the workers. */
  readonly csp?: boolean;
  /** Cover mode: served only with the cover cookie (the app's own files, M14). */
  readonly cookie?: boolean;
  /**
   * A file the page began to load after the first lists (M19): an older release's list doesn't
   * name it, and then it isn't fetched, as that release's page never loads it.
   */
  readonly newer?: boolean;
}

/** What a browser loads of the page, in the order it does (M15). */
export const PAGE_FILES: readonly PageFile[] = [
  { name: 'index.html', dest: 'document', csp: true },
  { name: 'styles.css', dest: 'style' },
  { name: 'app.js', dest: 'script' },
  { name: 'favicon.svg', dest: 'image' },
  { name: 'sw.js', dest: 'serviceworker', csp: true },
  { name: 'pow-worker.js', dest: 'worker', csp: true },
  // The tab's icon once a drop is open, and while files move (M19).
  { name: 'favicon-open.svg', dest: 'image', newer: true },
  { name: 'favicon-transfer.svg', dest: 'image', newer: true },
];

/** In cover mode (M13, M14): the cover's files, then the app's under their cover names. */
export const COVER_FILES: readonly PageFile[] = [
  { name: 'index.html', dest: 'document', csp: true },
  { name: 'compress.css', dest: 'style' },
  { name: 'compress.js', dest: 'script' },
  { name: 'icon.svg', dest: 'image' },
  { name: 'worker.js', dest: 'worker', csp: true },
  { name: 'assets/codec.js', dest: 'script', cookie: true },
  { name: 'assets/editor.css', dest: 'style', cookie: true },
  { name: 'save.js', dest: 'serviceworker', csp: true, cookie: true },
];

export type Mode = 'page' | 'cover';
export const LIST_NAMES: Readonly<Record<Mode, string>> = {
  page: 'dead-drop-page.sha256',
  cover: 'dead-drop-cover.sha256',
};
const FILES: Readonly<Record<Mode, readonly PageFile[]>> = { page: PAGE_FILES, cover: COVER_FILES };

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  html: 'text/html; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8',
  svg: 'image/svg+xml',
};

/** A list in `sha256sum` format, checked against the files of a mode. */
export interface PageList {
  readonly mode: Mode;
  readonly hashes: ReadonlyMap<string, string>;
}

/**
 * Reads a list: one `<sha256>  <name>` line per file, exactly the files of one mode, but for those
 * an older release's page didn't load yet.
 */
export function parseList(text: string): PageList {
  const hashes = new Map<string, string>();
  const lines = text.endsWith('\n') ? text.slice(0, -1).split('\n') : text.split('\n');
  for (const [i, line] of lines.entries()) {
    const match = /^([0-9a-f]{64}) [ *](\S+)$/.exec(line);
    if (!match?.[1] || !match[2]) throw new Error(`line ${i + 1} isn't "<sha256>  <name>"`);
    if (hashes.has(match[2])) throw new Error(`it names ${match[2]} twice`);
    hashes.set(match[2], match[1]);
  }
  const mode: Mode = hashes.has('compress.js') ? 'cover' : 'page';
  const names = FILES[mode].map((f) => f.name);
  const extra = [...hashes.keys()].filter((n) => !names.includes(n));
  if (extra.length > 0) throw new Error(`it names ${extra.join(', ')}, not a file of the page`);
  const missing = FILES[mode].filter((f) => !f.newer && !hashes.has(f.name)).map((f) => f.name);
  if (missing.length > 0) throw new Error(`it lacks ${missing.join(', ')}`);
  return { mode, hashes };
}

/** Writes a list: the files of a mode, sorted, as `sha256sum` does. */
export function formatList(hashes: ReadonlyMap<string, string>): string {
  return [...hashes.keys()]
    .sort()
    .map((name) => `${hashes.get(name)}  ${name}\n`)
    .join('');
}

export const sha256 = (bytes: Uint8Array): string =>
  createHash('sha256').update(bytes).digest('hex');

/** The cover page's settings element: its value is the instance's config, base64url (M14). */
const SETTINGS = '<meta name="settings" content="';

/**
 * The cover's page with its settings emptied, as the release's file has it, or why it can't be:
 * exactly one settings element, whose value is base64url. Anything else stays unmatched, so the
 * value can only ever be an attribute's value.
 */
export function blankSettings(html: Buffer): Buffer | string {
  const text = html.toString('latin1'); // one char per byte, so the bytes come back unchanged
  const at = text.indexOf(SETTINGS);
  if (at < 0 || text.indexOf(SETTINGS, at + 1) >= 0) return 'not exactly one settings element';
  const start = at + SETTINGS.length;
  const end = text.indexOf('"', start);
  if (end < 0 || !/^[A-Za-z0-9_-]*$/.test(text.slice(start, end))) {
    return 'its settings element holds more than base64url';
  }
  return Buffer.from(text.slice(0, start) + text.slice(end), 'latin1');
}

// ─── Headers ─────────────────────────────────────────────────────────────────────────────────

type Headers = Readonly<Record<string, string | readonly string[] | undefined>>;

function header(headers: Headers, name: string): string | undefined {
  const value = headers[name];
  return Array.isArray(value) ? value.join(', ') : (value as string | undefined);
}

const FALLBACK: Readonly<Record<string, readonly string[]>> = {
  'script-src-elem': ['script-src'],
  'script-src-attr': ['script-src'],
  'style-src-elem': ['style-src'],
  'style-src-attr': ['style-src'],
  'worker-src': ['child-src', 'script-src'],
  'frame-src': ['child-src'],
  'fenced-frame-src': ['frame-src', 'child-src'],
};
const FETCH_DIRECTIVES = [
  'default-src',
  'child-src',
  'connect-src',
  'fenced-frame-src',
  'font-src',
  'frame-src',
  'img-src',
  'manifest-src',
  'media-src',
  'object-src',
  'script-src',
  'script-src-attr',
  'script-src-elem',
  'style-src',
  'style-src-attr',
  'style-src-elem',
  'worker-src',
];

/**
 * Why a policy is looser than the app's own (server/http/headers.ts), or null: every fetch
 * directive, through its fallbacks to default-src, allows at most 'self' (object-src nothing), and
 * base-uri, form-action and frame-ancestors are 'none'. A fixed rule, not the release's header.
 */
export function looserThanApps(policy: string): string | null {
  const directives = new Map<string, string[]>();
  for (const part of policy.split(';')) {
    const [name, ...sources] = part.trim().toLowerCase().split(/\s+/);
    if (name && !directives.has(name)) directives.set(name, sources);
  }
  const allows = (sources: readonly string[]) =>
    sources.filter((s) => s !== "'none'" && s !== "'report-sample'");
  for (const name of FETCH_DIRECTIVES) {
    const chain = [name, ...(FALLBACK[name] ?? []), 'default-src'];
    const from = chain.find((d) => directives.has(d));
    if (from === undefined) return `nothing limits ${name}`;
    const wider = allows(directives.get(from) ?? []).filter(
      (s) => name === 'object-src' || s !== "'self'",
    );
    if (wider.length > 0) return `${name} allows ${wider.join(' ')}`;
  }
  for (const name of ['base-uri', 'form-action', 'frame-ancestors']) {
    const sources = directives.get(name);
    if (sources === undefined) return `nothing limits ${name}`;
    if (allows(sources).length > 0) return `${name} allows ${allows(sources).join(' ')}`;
  }
  return null;
}

/** What is wrong with a file's headers; `warnings` don't fail it. */
function headerProblems(
  file: PageFile,
  headers: Headers,
  now: number,
): { problems: string[]; warnings: string[] } {
  const problems: string[] = [];
  const warnings: string[] = [];
  const extension = file.name.slice(file.name.lastIndexOf('.') + 1);
  const type = header(headers, 'content-type') ?? '';
  const squeeze = (s: string) => s.toLowerCase().replace(/\s+/g, '');
  if (squeeze(type) !== squeeze(CONTENT_TYPES[extension] ?? '')) {
    problems.push(`Content-Type ${JSON.stringify(type)}, not ${CONTENT_TYPES[extension]}`);
  }
  if (header(headers, 'x-content-type-options')?.trim().toLowerCase() !== 'nosniff') {
    problems.push('no X-Content-Type-Options: nosniff');
  }
  for (const name of ['refresh', 'link']) {
    if (headers[name] !== undefined) problems.push(`a ${name} header, which the app never sends`);
  }
  if (file.csp) {
    const policies = (header(headers, 'content-security-policy') ?? '')
      .split(',')
      .filter((p) => p.trim() !== '');
    // Browsers enforce every policy they get: one as strict as the app's is enough.
    const reasons = policies.map(looserThanApps);
    if (!reasons.includes(null)) {
      problems.push(
        policies.length === 0
          ? 'no Content-Security-Policy'
          : `a Content-Security-Policy looser than the app's (${reasons[0]})`,
      );
    }
  }
  const cache = (header(headers, 'cache-control') ?? '').toLowerCase();
  const expires = Date.parse(header(headers, 'expires') ?? '');
  const revalidates = /(^|,)\s*(no-cache|no-store|max-age=0)\s*(,|$)/.test(cache);
  if (!revalidates || expires > now) {
    warnings.push(
      'browsers may keep it without asking again (Cache-Control without no-cache, no-store or max-age=0, or a future Expires): an altered copy could outlive a fix',
    );
  }
  return { problems, warnings };
}

// ─── Requests ────────────────────────────────────────────────────────────────────────────────

export interface Reply {
  readonly status: number;
  readonly headers: Headers;
  /** As it came, before any content encoding is undone. */
  readonly body: Buffer;
}

/** A GET of `url` with exactly these headers; throws when no reply comes. */
export type Request = (
  url: URL,
  headers: Readonly<Record<string, string>>,
  options?: { readonly timeoutMs?: number },
) => Promise<Reply>;

/** The Chrome major version the headers claim. Keep it current with Chrome's stable release. */
export const CHROME = 158;
const COMMON = {
  'user-agent': `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${CHROME}.0.0.0 Safari/537.36`,
  'sec-ch-ua': `"Chromium";v="${CHROME}", "Google Chrome";v="${CHROME}", "Not_A Brand";v="99"`,
  'sec-ch-ua-mobile': '?0',
  'sec-ch-ua-platform': '"Windows"',
  'accept-encoding': 'gzip, deflate, br, zstd',
  'accept-language': 'en-US,en;q=0.9',
};
const BY_DESTINATION: Readonly<Record<Destination, Readonly<Record<string, string>>>> = {
  document: {
    accept:
      'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7',
    'upgrade-insecure-requests': '1',
    'sec-fetch-dest': 'document',
    'sec-fetch-mode': 'navigate',
    'sec-fetch-site': 'none',
    'sec-fetch-user': '?1',
  },
  style: { accept: 'text/css,*/*;q=0.1', 'sec-fetch-dest': 'style', 'sec-fetch-mode': 'no-cors' },
  // Module scripts are fetched in CORS mode; same-origin GETs carry no Origin.
  script: { accept: '*/*', 'sec-fetch-dest': 'script', 'sec-fetch-mode': 'cors' },
  image: {
    accept: 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8',
    'sec-fetch-dest': 'image',
    'sec-fetch-mode': 'no-cors',
  },
  worker: { accept: '*/*', 'sec-fetch-dest': 'worker', 'sec-fetch-mode': 'same-origin' },
  serviceworker: {
    accept: '*/*',
    'cache-control': 'max-age=0',
    'service-worker': 'script',
    'sec-fetch-dest': 'serviceworker',
    'sec-fetch-mode': 'same-origin',
  },
};

/** The headers a browser sends for `dest`, as a first visit or with the ETag it kept. */
export function browserHeaders(
  dest: Destination,
  extra: { readonly etag?: string; readonly cookie?: string } = {},
): Record<string, string> {
  return {
    ...BY_DESTINATION[dest],
    ...(dest === 'document' ? {} : { 'sec-fetch-site': 'same-origin' }),
    ...COMMON,
    ...(extra.etag !== undefined && { 'if-none-match': extra.etag }),
    ...(extra.cookie !== undefined && { cookie: extra.cookie }),
  };
}

class TooLarge extends Error {}

/** A body as it came, at most MAX_BODY bytes. */
function readBody(stream: Readable): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    stream.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY) stream.destroy(new TooLarge());
      else chunks.push(chunk);
    });
    stream.on('end', () => resolve(Buffer.concat(chunks)));
    stream.on('error', reject);
  });
}

/**
 * Requests over the network, as a browser makes them: HTTP/2 when the server offers it over TLS
 * (one connection per origin), HTTP/1.1 otherwise, plain HTTP only where the caller allows it.
 * `ca` replaces the trusted CAs (tests); NODE_EXTRA_CA_CERTS adds to them.
 */
export function networkRequests(options: { readonly ca?: string | Buffer } = {}): {
  readonly request: Request;
  close(): void;
} {
  const sessions = new Map<string, http2.ClientHttp2Session>();

  const connect = (url: URL, timeoutMs: number): Promise<tls.TLSSocket> =>
    new Promise((resolve, reject) => {
      const host = url.hostname.replace(/^\[(.*)\]$/, '$1');
      const socket = tls.connect({
        host,
        port: Number(url.port || 443),
        ...(isIP(host) === 0 && { servername: host }),
        ALPNProtocols: ['h2', 'http/1.1'],
        ...(options.ca !== undefined && { ca: options.ca }),
      });
      socket.setTimeout(timeoutMs, () => socket.destroy(new Error('timed out')));
      socket.once('secureConnect', () => {
        socket.setTimeout(0);
        resolve(socket);
      });
      socket.once('error', reject);
    });

  const overH2 = (
    session: http2.ClientHttp2Session,
    url: URL,
    headers: Readonly<Record<string, string>>,
    timeoutMs: number,
  ): Promise<Reply> =>
    new Promise((resolve, reject) => {
      // The query too: GitHub's download links carry their signature in it.
      const path = `${url.pathname}${url.search}`;
      const stream = session.request({ ':method': 'GET', ':path': path, ...headers });
      stream.setTimeout(timeoutMs, () => stream.destroy(new Error('timed out')));
      stream.once('response', (got) => {
        const status = Number(got[':status']);
        const plain = Object.fromEntries(Object.entries(got).filter(([k]) => !k.startsWith(':')));
        readBody(stream).then((body) => resolve({ status, headers: plain, body }), reject);
      });
      stream.once('error', reject);
      stream.end();
    });

  const overH1 = (
    url: URL,
    headers: Readonly<Record<string, string>>,
    timeoutMs: number,
    socket?: tls.TLSSocket,
  ): Promise<Reply> =>
    new Promise((resolve, reject) => {
      // Node takes a connection of ours only when given no agent. The timeout counts from before
      // the connection, so a port that drops packets doesn't hold the check for minutes.
      const req = socket
        ? https.request(url, { method: 'GET', headers, createConnection: () => socket })
        : http.request(url, { method: 'GET', headers, agent: false, timeout: timeoutMs });
      req.setTimeout(timeoutMs, () => req.destroy(new Error('timed out')));
      req.once('response', (res) => {
        readBody(res).then(
          (body) => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }),
          reject,
        );
      });
      req.once('error', reject);
      req.end();
    });

  const request: Request = async (url, headers, { timeoutMs = 30_000 } = {}) => {
    if (url.protocol === 'http:') return overH1(url, headers, timeoutMs);
    const known = sessions.get(url.origin);
    if (known && !known.closed && !known.destroyed) {
      return overH2(known, url, headers, timeoutMs);
    }
    const socket = await connect(url, timeoutMs);
    if (socket.alpnProtocol !== 'h2') return overH1(url, headers, timeoutMs, socket);
    const session = http2.connect(url.origin, { createConnection: () => socket });
    session.on('error', () => sessions.delete(url.origin));
    sessions.set(url.origin, session);
    return overH2(session, url, headers, timeoutMs);
  };

  return {
    request,
    close() {
      for (const session of sessions.values()) session.close();
      sessions.clear();
    },
  };
}

/** The body with its content encodings undone, or why that can't be done. */
export function decodeBody(reply: Reply): Buffer | string {
  const codings = (header(reply.headers, 'content-encoding') ?? '')
    .split(',')
    .map((c) => c.trim().toLowerCase())
    .filter((c) => c !== '' && c !== 'identity');
  let body = reply.body;
  const limit = { maxOutputLength: MAX_BODY };
  try {
    for (const coding of codings.reverse()) {
      if (coding === 'gzip' || coding === 'x-gzip') body = zlib.gunzipSync(body, limit);
      else if (coding === 'br') body = zlib.brotliDecompressSync(body, limit);
      else if (coding === 'zstd') body = zlib.zstdDecompressSync(body, limit);
      else if (coding === 'deflate') {
        // Some servers send raw deflate under this name; browsers take both.
        try {
          body = zlib.inflateSync(body, limit);
        } catch (err) {
          if ((err as { code?: string }).code === 'ERR_BUFFER_TOO_LARGE') throw err;
          body = zlib.inflateRawSync(body, limit);
        }
      } else return `a content encoding it can't undo (${coding})`;
    }
  } catch (err) {
    return (err as { code?: string }).code === 'ERR_BUFFER_TOO_LARGE'
      ? `over ${MAX_BODY / 1024 / 1024} MiB decoded`
      : `a ${codings.join(', ')} body that doesn't decode`;
  }
  return body;
}

// ─── Releases ────────────────────────────────────────────────────────────────────────────────

const GITHUB_HEADERS = { 'user-agent': 'dead-drop-check-page', accept: '*/*' };

/** Thrown when no check can be made at all (exit 2), or when the release is a lie (exit 1). */
export class Stop extends Error {
  readonly status: 1 | 2;
  constructor(message: string, status: 1 | 2) {
    super(message);
    this.status = status;
  }
}

/** GitHub, following redirects only to its release-asset hosts. */
async function fromGithub(request: Request, path: string): Promise<Reply> {
  let url = new URL(`${GITHUB}/${REPOSITORY}/${path}`);
  for (let hops = 0; ; hops++) {
    let reply: Reply;
    try {
      reply = await request(url, GITHUB_HEADERS);
    } catch (err) {
      throw new Stop(`GitHub is out of reach: ${(err as Error).message}`, 2);
    }
    const location = header(reply.headers, 'location');
    if (reply.status < 300 || reply.status >= 400 || location === undefined) return reply;
    const next = new URL(location, url);
    const allowed =
      next.protocol === 'https:' &&
      (ASSET_HOSTS.has(next.hostname) ||
        (next.origin === GITHUB && next.pathname.startsWith(`/${REPOSITORY}/`)));
    if (!allowed || hops >= 3) {
      throw new Stop(`GitHub redirected to ${next.origin}, which isn't GitHub's`, 2);
    }
    url = next;
  }
}

/** A release's list, or a Stop saying why there is none. */
export async function releaseList(request: Request, tag: string, mode: Mode): Promise<PageList> {
  const reply = await fromGithub(request, `releases/download/${tag}/${LIST_NAMES[mode]}`);
  if (reply.status === 404) {
    const release = await fromGithub(request, `releases/tag/${tag}`);
    if (release.status === 404) throw new Stop(`It claims ${tag}, which was never released.`, 1);
    throw new Stop(
      `${tag} predates page lists: its page can't be checked, and an altered page could claim it too.`,
      2,
    );
  }
  if (reply.status !== 200) throw new Stop(`GitHub answered ${reply.status} for ${tag}'s list`, 2);
  let list: PageList;
  try {
    list = parseList(reply.body.toString('utf8'));
  } catch (err) {
    throw new Stop(`${tag}'s ${LIST_NAMES[mode]} is malformed: ${(err as Error).message}`, 2);
  }
  if (list.mode !== mode) throw new Stop(`${tag}'s ${LIST_NAMES[mode]} lists another page`, 2);
  return list;
}

/** The newest release's tag, from where GitHub's `latest` redirects; null if it doesn't say. */
async function newestRelease(request: Request): Promise<string | null> {
  try {
    const reply = await request(new URL(`${GITHUB}/${REPOSITORY}/releases/latest`), GITHUB_HEADERS);
    const location = header(reply.headers, 'location') ?? '';
    const tag = location.match(/^https:\/\/github\.com\/[^?#]+\/releases\/tag\/(v[^/?#]+)$/)?.[1];
    return tag && VERSION.test(tag.slice(1)) ? tag : null;
  } catch {
    return null;
  }
}

/** Whether release tag `a` comes after `b` (SemVer precedence; a prerelease before its release). */
export function newer(a: string, b: string): boolean {
  const parts = (tag: string) => {
    const [core = '', pre] = tag.slice(1).split(/-(.*)/s);
    return { nums: core.split('.').map(Number), pre };
  };
  const x = parts(a);
  const y = parts(b);
  for (let i = 0; i < 3; i++) {
    const d = (x.nums[i] ?? 0) - (y.nums[i] ?? 0);
    if (d !== 0) return d > 0;
  }
  if (x.pre === undefined || y.pre === undefined) return x.pre === undefined && y.pre !== undefined;
  return x.pre.localeCompare(y.pre, 'en', { numeric: true }) > 0;
}

// ─── The check ───────────────────────────────────────────────────────────────────────────────

export interface CheckOptions {
  /** The app's URL as visitors open it. */
  readonly url: string;
  /** `vX.Y.Z`: this release's list rather than the one the instance's version names. */
  readonly release?: string;
  /** A list at hand, and the name to call it by: no GitHub at all. */
  readonly list?: { readonly text: string; readonly name: string };
  /** Cover mode: the cover cookie (`__Host-sid=…`), for the app's own files. */
  readonly cookie?: string;
  readonly request: Request;
  readonly now?: () => number;
  readonly print: (line: string) => void;
}

const isLoopback = (host: string): boolean =>
  host === 'localhost' || host === '[::1]' || /^127(\.\d{1,3}){3}$/.test(host);

/** The app's root R from what the user gave: a slash at the end, nothing after the path. */
function appRoot(given: string): URL {
  let url: URL;
  try {
    url = new URL(given);
  } catch {
    throw new Stop(`${given} isn't a URL`, 2);
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Stop('the URL must start with https://', 2);
  }
  if (url.protocol === 'http:' && !isLoopback(url.hostname)) {
    throw new Stop('plain http:// is checked only on this machine: give the https:// URL', 2);
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Stop('give the app’s URL without a user, query or fragment', 2);
  }
  if (!url.pathname.endsWith('/')) url.pathname += '/';
  return url;
}

/** One line of the report. */
const line = (word: string, what: string, detail?: string): string =>
  `${word.padEnd(5)} ${what}${detail ? `: ${detail}` : ''}`;

/**
 * Checks the page at `options.url`. Returns the exit status: 0 when every file, header and
 * redirect passes, 1 when one doesn't, 2 when no check could be made.
 */
export async function checkPage(options: CheckOptions): Promise<0 | 1 | 2> {
  const { request, print } = options;
  const now = options.now ?? Date.now;
  try {
    const root = appRoot(options.url);
    const instance = async (
      url: URL,
      headers: Record<string, string>,
      timeoutMs?: number,
    ): Promise<Reply> => {
      try {
        return await request(url, headers, timeoutMs === undefined ? {} : { timeoutMs });
      } catch (err) {
        if (err instanceof TooLarge) return { status: -1, headers: {}, body: Buffer.alloc(0) };
        const why = (err as Error).message;
        const hint = /certificate/i.test(why)
          ? ' (behind a proxy that intercepts TLS, put its CA in NODE_EXTRA_CA_CERTS)'
          : '';
        throw new Stop(`${url.origin} is out of reach: ${why}${hint}`, 2);
      }
    };

    // Which list: one at hand, or the release's, picked by what R serves.
    let tag: string | undefined;
    let list: PageList | undefined;
    if (options.list) {
      try {
        list = parseList(options.list.text);
      } catch (err) {
        throw new Stop(`${options.list.name}: ${(err as Error).message}`, 2);
      }
    } else if (options.release !== undefined) {
      if (!options.release.startsWith('v') || !VERSION.test(options.release.slice(1))) {
        throw new Stop('--release takes a release tag, such as v1.2.0', 2);
      }
      tag = options.release;
    } else {
      const health = await instance(new URL('healthz', root), {
        accept: 'application/json',
        'user-agent': COMMON['user-agent'],
      });
      let version: unknown;
      try {
        version = (JSON.parse(health.body.toString('utf8')) as { version?: unknown }).version;
      } catch {}
      if (health.status !== 200 || version === undefined) {
        throw new Stop(
          `${root.href}healthz shows no version (in cover mode it doesn't): give --release or --list`,
          2,
        );
      }
      if (typeof version !== 'string' || !VERSION.test(version)) {
        throw new Stop('The instance reports an invalid version.', 1);
      }
      tag = `v${version}`;
    }

    const first = await instance(root, browserHeaders('document'));
    const firstBody = decodeBody(first);
    const covered =
      typeof firstBody !== 'string' && firstBody.toString('latin1').includes(SETTINGS);
    const mode: Mode = list?.mode ?? (covered ? 'cover' : 'page');
    if (tag !== undefined) list = await releaseList(request, tag, mode);
    if (!list) throw new Stop('no list', 2);
    const what = tag === undefined ? `the page ${options.list?.name} lists` : `release ${tag}'s`;
    print(`Checking ${root.href} against ${what}${mode === 'cover' ? ' (cover mode)' : ''}.`);

    // What a browser loads: R, each file, and R/index.html, which a server could answer otherwise.
    type Item = { label: string; file: PageFile; url: URL };
    const items: Item[] = [];
    for (const file of list.mode === 'cover' ? COVER_FILES : PAGE_FILES) {
      if (!list.hashes.has(file.name)) continue; // a newer file, which this release doesn't load
      if (file.name === 'index.html') items.push({ label: root.pathname, file, url: root });
      else items.push({ label: file.name, file, url: new URL(file.name, root) });
    }
    const index = items[0]?.file;
    if (index) items.push({ label: 'index.html', file: index, url: new URL('index.html', root) });

    const problems = new Map<string, string[]>();
    const warnings = new Map<string, string[]>();
    const fail = (label: string, why: string) =>
      problems.set(label, [...(problems.get(label) ?? []), why]);
    const etags = new Map<string, string | undefined>();
    let unchecked = 0;

    const compare = (item: Item, reply: Reply): string | null => {
      const body = decodeBody(reply);
      if (typeof body === 'string') return body;
      let bytes: Buffer | string = body;
      if (list?.mode === 'cover' && item.file.name === 'index.html') bytes = blankSettings(body);
      if (typeof bytes === 'string') return bytes;
      return sha256(bytes) === list?.hashes.get(item.file.name) ? null : 'differs';
    };
    const statusProblem = (status: number): string =>
      status >= 300 && status < 400 && status !== 304 ? `a redirect (${status})` : String(status);

    for (const [pass, returning] of [
      ['first visit', false],
      ['returning visit', true],
    ] as const) {
      for (const item of items) {
        if (item.file.cookie && options.cookie === undefined) continue;
        if (returning && problems.has(item.label)) continue;
        const etag = returning ? etags.get(item.label) : undefined;
        const reply =
          item.url === root && !returning
            ? first
            : await instance(
                item.url,
                browserHeaders(item.file.dest, {
                  ...(etag !== undefined && { etag }),
                  ...(item.file.cookie &&
                    options.cookie !== undefined && { cookie: options.cookie }),
                }),
              );
        if (returning && reply.status === 304 && etag !== undefined) continue;
        if (reply.status === -1) {
          fail(item.label, `over ${MAX_BODY / 1024 / 1024} MiB`);
          continue;
        }
        if (reply.status !== 200) {
          const expired =
            item.file.cookie && reply.status === 404 ? ' (as to an expired cookie)' : '';
          fail(item.label, `${statusProblem(reply.status)} on a ${pass}${expired}`);
          continue;
        }
        const wrong = compare(item, reply);
        if (wrong) fail(item.label, returning ? `${wrong} on a returning visit` : wrong);
        if (returning) continue;
        etags.set(item.label, header(reply.headers, 'etag'));
        const found = headerProblems(item.file, reply.headers, now());
        for (const why of found.problems) fail(item.label, why);
        if (found.warnings.length > 0) warnings.set(item.label, found.warnings);
      }
    }

    for (const item of items) {
      if (item.file.cookie && options.cookie === undefined) {
        unchecked++;
        print(line('skip', item.label, 'it answers only to the cover cookie'));
        continue;
      }
      const why = problems.get(item.label);
      print(line(why ? 'FAIL' : 'ok', item.label, why?.join('; ')));
      for (const warning of warnings.get(item.label) ?? []) {
        print(line('warn', item.label, warning));
      }
    }

    // Under a base path, R without its slash must lead to R, and nowhere else.
    if (root.pathname !== '/') {
      const bare = new URL(root.href.slice(0, -1));
      const reply = await instance(bare, browserHeaders('document'));
      const location = header(reply.headers, 'location');
      const target = location === undefined ? undefined : new URL(location, bare);
      const ok = reply.status === 301 && target?.href === root.href;
      if (!ok) fail('redirect', `${bare.pathname} answers ${reply.status} ${location ?? ''}`);
      print(
        line(
          ok ? 'ok' : 'FAIL',
          `${bare.pathname} → ${root.pathname}`,
          ok
            ? undefined
            : `answers ${reply.status}${location ? ` → ${location}` : ''}, not a 301 to ${root.pathname}`,
        ),
      );
    }

    // Port 80, if it answers at all, must send visitors to R over HTTPS.
    if (root.protocol === 'https:' && root.port === '') {
      const plain = new URL(root.href);
      plain.protocol = 'http:';
      let reply: Reply | null = null;
      try {
        reply = await request(plain, browserHeaders('document'), { timeoutMs: 5_000 });
      } catch {
        print(line('ok', 'port 80', "it doesn't answer"));
      }
      if (reply) {
        const location = header(reply.headers, 'location');
        const ok = [301, 302, 307, 308].includes(reply.status) && location === root.href;
        if (!ok) fail('port 80', 'no redirect to HTTPS');
        print(
          line(
            ok ? 'ok' : 'FAIL',
            'port 80',
            ok
              ? `redirects to ${root.href}`
              : `answers ${reply.status}${location ? ` → ${location}` : ''}, not a redirect to ${root.href}`,
          ),
        );
      }
    }

    const passed = problems.size === 0;
    const where = mode === 'cover' ? 'The cover' : 'The page';
    const verdict =
      tag === undefined
        ? `${where} at ${root.href} is ${passed ? '' : 'not '}the page ${options.list?.name} lists.`
        : `${where} at ${root.href} is ${passed ? '' : 'not '}release ${tag}'s.`;
    print('');
    print(verdict);
    if (passed && unchecked > 0) {
      print("The app's own files weren't checked: put the cover cookie in CHECK_PAGE_COOKIE.");
    }
    if (passed) {
      print("A pass doesn't show that every visitor gets this page: see docs/INSTALL.md §7.2.");
    }
    if (tag !== undefined) {
      const newest = await newestRelease(request);
      if (newest !== null && newer(newest, tag)) print(`A newer release exists: ${newest}.`);
    }
    return passed ? 0 : 1;
  } catch (err) {
    if (!(err instanceof Stop)) throw err;
    print(err.message);
    if (err.status === 2) print('No check was made: this is not a pass.');
    return err.status;
  }
}

// ─── As a script ─────────────────────────────────────────────────────────────────────────────

const USAGE = 'usage: node check-page.ts <URL> [--release vX.Y.Z | --list <file>]';

export async function main(
  argv: readonly string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env,
): Promise<0 | 1 | 2> {
  const print = (text: string) => process.stdout.write(`${text}\n`);
  let url: string | undefined;
  let release: string | undefined;
  let listPath: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--release' && release === undefined) release = argv[++i];
    else if (arg === '--list' && listPath === undefined) listPath = argv[++i];
    else if (arg !== undefined && !arg.startsWith('-') && url === undefined) url = arg;
    else {
      process.stderr.write(`${USAGE}\n`);
      return 2;
    }
  }
  if (url === undefined || (release !== undefined && listPath !== undefined)) {
    process.stderr.write(`${USAGE}\n`);
    return 2;
  }
  let list: { text: string; name: string } | undefined;
  if (listPath !== undefined) {
    try {
      list = {
        text: await readFile(listPath, 'utf8'),
        name: listPath.split('/').pop() ?? listPath,
      };
    } catch (err) {
      process.stderr.write(`can't read ${listPath}: ${(err as Error).message}\n`);
      return 2;
    }
  }
  const cookie = env.CHECK_PAGE_COOKIE?.trim() || undefined;
  const net = networkRequests();
  try {
    return await checkPage({
      url,
      ...(release !== undefined && { release }),
      ...(list && { list }),
      ...(cookie !== undefined && { cookie }),
      request: net.request,
      print,
    });
  } finally {
    net.close();
  }
}

// Run as a script, not when a test imports it.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (err: unknown) => {
      process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
      process.stderr.write('No check was made: this is not a pass.\n');
      process.exitCode = 2;
    },
  );
}
