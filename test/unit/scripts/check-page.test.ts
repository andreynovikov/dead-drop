/**
 * The page check (M15, scripts/check-page.ts) against a site made up in the test: what a pass
 * needs (every file the release's, on a first and a returning visit, with headers that can't steer
 * it), what fails it, where it stops without a verdict (exit 2, never a pass), and what it asks of
 * GitHub. The real network, HTTP/2 and a real server: test/integration/check-page.test.ts.
 */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { describe, test } from 'node:test';
import * as zlib from 'node:zlib';
import {
  blankSettings,
  browserHeaders,
  CHROME,
  COVER_FILES,
  checkPage,
  decodeBody,
  formatList,
  LIST_NAMES,
  looserThanApps,
  MAX_BODY,
  main,
  newer,
  PAGE_FILES,
  parseList,
  type Reply,
  type Request,
  sha256,
} from '../../../scripts/check-page.ts';
import { COVER_FOLDER, COVERED_APP_FILES } from '../../../server/http/app.ts';
import { SECURITY_HEADERS } from '../../../server/http/headers.ts';
import {
  COVER_APP_SCRIPT,
  COVER_APP_STYLES,
  COVER_DOWNLOAD_WORKER,
} from '../../../shared/contract.ts';

const CSP = SECURITY_HEADERS['Content-Security-Policy'] ?? '';
const SETTINGS = '<meta name="settings" content="';

// ─── A made-up release and a site that serves it ─────────────────────────────────────────────

const PAGE = new Map<string, Buffer>([
  ['index.html', Buffer.from('<!doctype html><script type="module" src="app.js"></script>\n')],
  ['styles.css', Buffer.from('body { margin: 0 }\n')],
  ['app.js', Buffer.from('console.log("the app");\n')],
  ['favicon.svg', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>\n')],
  ['sw.js', Buffer.from('self.addEventListener("fetch", () => {});\n')],
  ['pow-worker.js', Buffer.from('onmessage = () => {};\n')],
  ['favicon-open.svg', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><circle/></svg>\n')],
  ['favicon-transfer.svg', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><g/></svg>\n')],
]);
/** The tab's icons (M19): a release from before them has neither in its page or its list. */
const NEWER = ['favicon-open.svg', 'favicon-transfer.svg'];
const OLDER_PAGE = new Map([...PAGE].filter(([name]) => !NEWER.includes(name)));
const COVER_INDEX = `<!doctype html>${SETTINGS}" /><script src="compress.js"></script>\n`;
const COVER = new Map<string, Buffer>([
  ['index.html', Buffer.from(COVER_INDEX)],
  ['compress.css', Buffer.from('main { color: gray }\n')],
  ['compress.js', Buffer.from('console.log("a compressor");\n')],
  ['icon.svg', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><circle r="1"/></svg>\n')],
  ['worker.js', PAGE.get('pow-worker.js') as Buffer],
  ['assets/codec.js', PAGE.get('app.js') as Buffer],
  ['assets/editor.css', PAGE.get('styles.css') as Buffer],
  ['save.js', PAGE.get('sw.js') as Buffer],
]);
const listOf = (files: ReadonlyMap<string, Buffer>) =>
  formatList(new Map([...files].map(([name, bytes]) => [name, sha256(bytes)])));
const PAGE_LIST = listOf(PAGE);
const OLDER_PAGE_LIST = listOf(OLDER_PAGE);
const COVER_LIST = listOf(COVER);

const TYPES: Record<string, string> = {
  html: 'text/html; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8',
  svg: 'image/svg+xml',
};

type Headers = Record<string, string>;
type Route = (headers: Headers) => Reply;
interface Seen {
  readonly url: string;
  readonly headers: Headers;
}

const reply = (status: number, headers: Headers = {}, body: Buffer | string = ''): Reply => ({
  status,
  headers,
  body: Buffer.from(body),
});

/** A file as the app's server sends it: its type, the security headers, an ETag, 304 on a match. */
function file(name: string, bytes: Buffer, extra: Headers = {}): Route {
  const etag = `"${sha256(bytes).slice(0, 16)}"`;
  return (headers) => {
    const base: Headers = {
      'content-type': TYPES[name.slice(name.lastIndexOf('.') + 1)] ?? 'text/plain',
      'x-content-type-options': 'nosniff',
      'content-security-policy': CSP,
      'cache-control': 'no-cache',
      etag,
      ...extra,
    };
    if (headers['if-none-match'] === etag) return reply(304, { etag });
    return reply(200, base, bytes);
  };
}

const ROOT = 'https://drop.example.org/';

/** The site at `root`: the page's files, or the cover's (index.html filled with settings). */
function site(
  root = ROOT,
  files: ReadonlyMap<string, Buffer> = PAGE,
  extra: Record<string, Route> = {},
): Record<string, Route> {
  const routes: Record<string, Route> = {};
  for (const [name, bytes] of files) {
    const served =
      files === COVER && name === 'index.html'
        ? Buffer.from(COVER_INDEX.replace(`${SETTINGS}"`, `${SETTINGS}eyJ2IjoxfQ"`))
        : bytes;
    routes[new URL(name, root).href] = file(name, served);
    if (name === 'index.html') routes[root] = file(name, served);
  }
  return { ...routes, ...extra };
}

/** Requests answered from `routes` by URL; anything else is out of reach. Records every request. */
function fake(routes: Record<string, Route | Reply>): { request: Request; seen: Seen[] } {
  const seen: Seen[] = [];
  const request: Request = async (url, headers) => {
    seen.push({ url: url.href, headers: { ...headers } });
    const route = routes[url.href];
    if (route === undefined) throw new Error('connect ECONNREFUSED');
    return typeof route === 'function' ? route({ ...headers }) : route;
  };
  return { request, seen };
}

async function run(
  routes: Record<string, Route | Reply>,
  options: {
    url?: string;
    list?: string;
    release?: string;
    cookie?: string;
    healthz?: boolean;
  } = {},
): Promise<{ code: number; out: string; seen: Seen[] }> {
  const { request, seen } = fake(routes);
  const lines: string[] = [];
  const text = options.list ?? (options.release || options.healthz ? undefined : PAGE_LIST);
  const code = await checkPage({
    url: options.url ?? ROOT,
    ...(text !== undefined && { list: { text, name: 'list.sha256' } }),
    ...(options.release !== undefined && { release: options.release }),
    ...(options.cookie !== undefined && { cookie: options.cookie }),
    request,
    now: () => Date.parse('2026-12-15T12:00:00Z'),
    print: (line) => lines.push(line),
  });
  return { code, out: lines.join('\n'), seen };
}

/** The report line for `label`. */
const lineFor = (out: string, label: string) =>
  out.split('\n').find((l) => l.slice(6).split(':')[0] === label) ?? '';

// ─── GitHub ──────────────────────────────────────────────────────────────────────────────────

const REPO = 'https://github.com/andreynovikov/dead-drop';
const ASSET = 'https://release-assets.githubusercontent.com/github-production-release-asset/1';

/** GitHub with release `tag` and its lists, `latest` naming `newest`. */
function github(tag: string, newest = tag, lists = true): Record<string, Route | Reply> {
  const routes: Record<string, Route | Reply> = {
    [`${REPO}/releases/tag/${tag}`]: reply(200, {}, '<html>'),
    [`${REPO}/releases/latest`]: reply(302, { location: `${REPO}/releases/tag/${newest}` }),
  };
  for (const [mode, text] of [
    ['page', PAGE_LIST],
    ['cover', COVER_LIST],
  ] as const) {
    const at = `${REPO}/releases/download/${tag}/${LIST_NAMES[mode]}`;
    routes[at] = lists ? reply(302, { location: `${ASSET}/${mode}?sig=x` }) : reply(404);
    routes[`${ASSET}/${mode}?sig=x`] = reply(200, {}, text);
  }
  return routes;
}

const healthz = (version: unknown, root = ROOT): Record<string, Reply> => ({
  [`${root}healthz`]: reply(200, {}, JSON.stringify({ ok: true, version })),
});

// ─── Tests ───────────────────────────────────────────────────────────────────────────────────

describe('the lists', () => {
  test('a list round-trips, in sha256sum format, sorted', () => {
    const list = parseList(PAGE_LIST);
    assert.equal(list.mode, 'page');
    assert.equal(formatList(list.hashes), PAGE_LIST);
    assert.match(PAGE_LIST, /^([0-9a-f]{64} {2}\S+\n){8}$/);
    const names = PAGE_LIST.trim()
      .split('\n')
      .map((l) => l.slice(66));
    assert.deepEqual(names, [...names].sort());
    assert.equal(parseList(COVER_LIST).mode, 'cover');
    assert.equal(
      parseList(PAGE_LIST.replace(/ {2}/g, ' *')).mode,
      'page',
      "sha256sum's binary mark",
    );
  });

  test('a list must name exactly the files of one page, once each', () => {
    const lines = PAGE_LIST.trim().split('\n');
    const hash = 'a'.repeat(64);
    assert.throws(() => parseList(lines.slice(1).join('\n')), /lacks/);
    assert.throws(() => parseList(`${PAGE_LIST}${hash}  extra.js\n`), /extra\.js/);
    assert.throws(() => parseList(`${PAGE_LIST}${lines[0]}\n`), /twice/);
    assert.throws(() => parseList(PAGE_LIST.replace(/[0-9a-f]/, 'A')), /line 1/);
    assert.throws(() => parseList(PAGE_LIST.replaceAll('\n', '\r\n')), /line 1/);
    assert.throws(() => parseList(`${PAGE_LIST}\n`), /line 9/);
    assert.throws(() => parseList(`${PAGE_LIST}${hash}  compress.js\n`), /lacks|names/);
  });

  test("an older release's list may leave out the files its page didn't load yet, and only those", () => {
    assert.deepEqual(
      PAGE_FILES.filter((f) => f.newer).map((f) => f.name),
      NEWER,
    );
    const older = parseList(OLDER_PAGE_LIST);
    assert.equal(older.mode, 'page');
    assert.deepEqual([...older.hashes.keys()].sort(), [...OLDER_PAGE.keys()].sort());
    // Without the logo it's no list of any release.
    const noLogo = listOf(new Map([...OLDER_PAGE].filter(([name]) => name !== 'favicon.svg')));
    assert.throws(() => parseList(noLogo), /lacks favicon\.svg$/);
  });

  test("the cover's names are the server's, and its app files the page's own", () => {
    assert.deepEqual(
      COVER_FILES.filter((f) => f.cookie)
        .map((f) => f.name)
        .sort(),
      [...COVERED_APP_FILES.keys()].sort(),
    );
    assert.deepEqual(
      [COVER_APP_SCRIPT, COVER_APP_STYLES, COVER_DOWNLOAD_WORKER].map(
        (n) => PAGE_FILES.find((f) => f.name === COVERED_APP_FILES.get(n))?.dest,
      ),
      ['script', 'style', 'serviceworker'],
    );
    assert.equal(COVER_FOLDER, 'cover');
    // The page and the workers carry the policy; documents and workers are where it applies.
    for (const f of [...PAGE_FILES, ...COVER_FILES]) {
      assert.equal(
        f.csp === true,
        ['document', 'worker', 'serviceworker'].includes(f.dest),
        f.name,
      );
    }
  });

  test("blankSettings empties the cover's settings, and takes nothing but base64url", () => {
    const filled = Buffer.from(COVER_INDEX.replace(`${SETTINGS}"`, `${SETTINGS}eyJ2Ijox_-Q"`));
    assert.deepEqual(blankSettings(filled), Buffer.from(COVER_INDEX));
    assert.deepEqual(blankSettings(Buffer.from(COVER_INDEX)), Buffer.from(COVER_INDEX));
    assert.match(String(blankSettings(Buffer.from('<p>no settings</p>'))), /exactly one/);
    assert.match(String(blankSettings(Buffer.from(COVER_INDEX + COVER_INDEX))), /exactly one/);
    for (const value of ['a"><script>x()</script', 'a b', 'a=', 'a/b', 'a+b', 'é']) {
      const html = Buffer.from(COVER_INDEX.replace(`${SETTINGS}"`, `${SETTINGS}${value}"`));
      assert.equal(typeof blankSettings(html), value.includes('"') ? 'object' : 'string', value);
    }
  });
});

describe('the policy rule', () => {
  test("the app's own policy passes it", () => {
    assert.equal(looserThanApps(CSP), null);
    assert.equal(looserThanApps(`${CSP.toUpperCase()}`), null, 'case');
    assert.equal(
      looserThanApps(
        "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      ),
      null,
      'a stricter one',
    );
  });

  test('anything looser fails it', () => {
    const looser: [string, RegExp][] = [
      [CSP.replace("script-src 'self'", "script-src 'self' 'unsafe-inline'"), /script-src/],
      [CSP.replace("script-src 'self'", "script-src 'self' 'unsafe-eval'"), /script-src/],
      [CSP.replace("connect-src 'self'", "connect-src 'self' https://evil.example"), /connect/],
      [CSP.replace("img-src 'self'", 'img-src *'), /img-src/],
      [CSP.replace("object-src 'none'", "object-src 'self'"), /object-src/],
      [CSP.replace("default-src 'self'", 'default-src *'), /default-src allows \*/],
      [CSP.replace("worker-src 'self'", 'worker-src data:'), /worker-src/],
      [`${CSP}; script-src-elem https:`, /script-src-elem/],
      [CSP.replace("default-src 'self'; ", ''), /nothing limits default-src/],
      [CSP.replace("; base-uri 'none'", ''), /nothing limits base-uri/],
      [CSP.replace("form-action 'none'", "form-action 'self'"), /form-action/],
      [CSP.replace("frame-ancestors 'none'", 'frame-ancestors *'), /frame-ancestors/],
      ["default-src 'self' 'nonce-abc'; base-uri 'none'; form-action 'none'", /nonce|frame/],
      ['', /nothing limits/],
    ];
    for (const [policy, why] of looser) {
      assert.match(looserThanApps(policy) ?? 'passed', why, policy);
    }
    // The first of a repeated directive counts, as browsers have it.
    assert.match(looserThanApps(`script-src *; ${CSP}`) ?? '', /script-src/);
    assert.equal(looserThanApps(`${CSP}; script-src *`), null);
  });
});

describe('requests', () => {
  test("a current Chrome's headers, by what is loaded", () => {
    const doc = browserHeaders('document');
    assert.equal(doc['sec-fetch-dest'], 'document');
    assert.equal(doc['sec-fetch-mode'], 'navigate');
    assert.equal(doc['sec-fetch-site'], 'none');
    assert.match(doc['user-agent'] ?? '', new RegExp(`Chrome/${CHROME}\\.0\\.0\\.0 `));
    assert.match(doc['accept-encoding'] ?? '', /zstd/);
    const sw = browserHeaders('serviceworker', { etag: '"x"', cookie: 'sid=y' });
    assert.equal(sw['service-worker'], 'script');
    assert.equal(sw['sec-fetch-site'], 'same-origin');
    assert.equal(sw['if-none-match'], '"x"');
    assert.equal(sw.cookie, 'sid=y');
    assert.equal(browserHeaders('script').cookie, undefined);
    assert.equal(browserHeaders('script')['if-none-match'], undefined);
  });

  test('every content encoding a browser takes is undone, within MAX_BODY', () => {
    const text = Buffer.from('the page '.repeat(1000));
    const as = (coding: string, body: Buffer) => reply(200, { 'content-encoding': coding }, body);
    assert.deepEqual(decodeBody(as('gzip', zlib.gzipSync(text))), text);
    assert.deepEqual(decodeBody(as('br', zlib.brotliCompressSync(text))), text);
    assert.deepEqual(decodeBody(as('zstd', zlib.zstdCompressSync(text))), text);
    assert.deepEqual(decodeBody(as('deflate', zlib.deflateSync(text))), text);
    assert.deepEqual(decodeBody(as('deflate', zlib.deflateRawSync(text))), text);
    assert.deepEqual(
      decodeBody(as('gzip, br', zlib.brotliCompressSync(zlib.gzipSync(text)))),
      text,
    );
    assert.deepEqual(decodeBody(as('identity', text)), text);
    assert.match(String(decodeBody(as('compress', text))), /can't undo/);
    assert.match(String(decodeBody(as('gzip', text))), /doesn't decode/);
    const bomb = zlib.gzipSync(Buffer.alloc(MAX_BODY + 1));
    assert.match(String(decodeBody(as('gzip', bomb))), /over 8 MiB/);
  });

  test('releases are ordered as SemVer has them', () => {
    assert.ok(newer('v1.10.0', 'v1.9.9'));
    assert.ok(newer('v2.0.0', 'v1.99.99'));
    assert.ok(newer('v1.3.0', 'v1.3.0-rc.2'));
    assert.ok(newer('v1.3.0-rc.10', 'v1.3.0-rc.9'));
    assert.ok(!newer('v1.3.0', 'v1.3.0'));
    assert.ok(!newer('v1.3.0-rc.1', 'v1.3.0'));
    assert.ok(!newer('v1.2.9', 'v1.3.0'));
  });

  test('the tool needs nothing but Node: its only imports are built-ins', async () => {
    const source = await readFile(
      new URL('../../../scripts/check-page.ts', import.meta.url),
      'utf8',
    );
    const specifiers = [...source.matchAll(/^import .* from '([^']+)';$/gm)].map((m) => m[1]);
    assert.ok(specifiers.length > 0);
    for (const s of specifiers) assert.match(s ?? '', /^node:/);
    assert.doesNotMatch(source, /\bimport\(/);
  });
});

describe('checkPage', () => {
  test("the release's page passes, file by file, on a first and a returning visit", async () => {
    const { code, out, seen } = await run(site());
    assert.equal(code, 0, out);
    for (const label of ['/', 'styles.css', 'app.js', 'favicon.svg', 'sw.js', 'pow-worker.js']) {
      assert.match(lineFor(out, label), /^ok /, label);
    }
    for (const label of NEWER) assert.match(lineFor(out, label), /^ok /, label);
    assert.match(lineFor(out, 'index.html'), /^ok /, 'R/index.html as well');
    assert.match(
      out,
      /The page at https:\/\/drop\.example\.org\/ is the page list\.sha256 lists\./,
    );
    assert.match(out, /doesn't show that every visitor gets this page/);
    // A returning visit asks with the ETag it got, as a browser does.
    const revalidated = seen.filter((s) => s.headers['if-none-match'] !== undefined);
    assert.equal(revalidated.length, 9);
    assert.ok(seen.every((s) => s.headers.cookie === undefined));
    // The first visit asks as a browser's first visit does: each file with its destination's
    // headers, nothing kept from before.
    const first = seen.slice(0, 9);
    assert.ok(first.every((s) => s.headers['if-none-match'] === undefined));
    const dest = (url: string) => first.find((s) => s.url === url)?.headers['sec-fetch-dest'];
    assert.equal(dest(ROOT), 'document');
    assert.equal(dest(`${ROOT}styles.css`), 'style');
    assert.equal(dest(`${ROOT}app.js`), 'script');
    assert.equal(dest(`${ROOT}favicon.svg`), 'image');
    for (const name of NEWER) assert.equal(dest(`${ROOT}${name}`), 'image', name);
    assert.equal(dest(`${ROOT}sw.js`), 'serviceworker');
    assert.equal(dest(`${ROOT}pow-worker.js`), 'worker');
    const sw = first.find((s) => s.url === `${ROOT}sw.js`)?.headers;
    assert.equal(sw?.['service-worker'], 'script');
    assert.equal(sw?.['cache-control'], 'max-age=0');
    assert.ok(seen.every((s) => !s.url.includes('?')));
  });

  test('a changed byte anywhere fails it', async () => {
    for (const name of PAGE.keys()) {
      const changed = Buffer.from(PAGE.get(name) as Buffer);
      changed[0] = (changed[0] ?? 0) ^ 1;
      const { code, out } = await run({
        ...site(),
        [new URL(name, ROOT).href]: file(name, changed),
      });
      assert.equal(code, 1, name);
      assert.match(lineFor(out, name), /^FAIL .*differs/, name);
      assert.match(out, /is not the page list\.sha256 lists\./);
      assert.doesNotMatch(out, /tamper/i, 'a dev build or a folder of its own differs too');
    }
    const index = Buffer.from(`${PAGE.get('index.html')}<!-- -->`);
    const { code, out } = await run({ ...site(), [ROOT]: file('index.html', index) });
    assert.equal(code, 1);
    assert.match(lineFor(out, '/'), /^FAIL .*differs/);
  });

  test('a file served otherwise on a returning visit fails it', async () => {
    const altered = Buffer.from('console.log("altered");\n');
    const genuine = file('app.js', PAGE.get('app.js') as Buffer);
    const twoFaced: Route = (headers) =>
      headers['if-none-match'] === undefined ? genuine(headers) : file('app.js', altered)({});
    const { code, out } = await run({ ...site(), [`${ROOT}app.js`]: twoFaced });
    assert.equal(code, 1);
    assert.match(lineFor(out, 'app.js'), /differs on a returning visit/);
  });

  test('a 304 is a pass only for the ETag the first visit got', async () => {
    const always304: Route = () => reply(304, { etag: '"x"' });
    const first = await run({ ...site(), [`${ROOT}app.js`]: always304 });
    assert.equal(first.code, 1);
    assert.match(lineFor(first.out, 'app.js'), /304 on a first visit/);
    // No ETag on the first visit: a 304 can't answer a question the browser didn't ask.
    const genuine = file('app.js', PAGE.get('app.js') as Buffer)({});
    const { etag: _, ...withoutEtag } = genuine.headers as Headers;
    let calls = 0;
    const noEtag: Route = () => (calls++ === 0 ? { ...genuine, headers: withoutEtag } : reply(304));
    const second = await run({ ...site(), [`${ROOT}app.js`]: noEtag });
    assert.equal(second.code, 1, second.out);
    assert.match(lineFor(second.out, 'app.js'), /304 on a returning visit/);
  });

  test('a redirect fails it, and is never followed', async () => {
    const away = 'https://cdn.example.net/app.js';
    const { code, out, seen } = await run({
      ...site(),
      [`${ROOT}app.js`]: reply(302, { location: away }),
      [away]: file('app.js', PAGE.get('app.js') as Buffer),
    });
    assert.equal(code, 1);
    assert.match(lineFor(out, 'app.js'), /a redirect \(302\)/);
    assert.ok(!seen.some((s) => s.url === away));
  });

  test("a release's page from before the tab's icons passes on its list, which names neither", async () => {
    const { code, out, seen } = await run(site(ROOT, OLDER_PAGE), { list: OLDER_PAGE_LIST });
    assert.equal(code, 0, out);
    assert.ok(!seen.some((s) => NEWER.some((name) => s.url === `${ROOT}${name}`)));
    // Held to a newer list, it lacks them.
    const gone = Object.fromEntries(NEWER.map((name) => [`${ROOT}${name}`, reply(404)]));
    const newer = await run({ ...site(ROOT, OLDER_PAGE), ...gone });
    assert.equal(newer.code, 1);
    for (const name of NEWER) assert.match(lineFor(newer.out, name), /^FAIL .*404/, name);
  });

  test('a missing file, or an error, fails it', async () => {
    for (const status of [404, 500, 403]) {
      const { code, out } = await run({ ...site(), [`${ROOT}sw.js`]: reply(status) });
      assert.equal(code, 1);
      assert.match(lineFor(out, 'sw.js'), new RegExp(`${status} on a first visit`));
    }
  });

  test('headers that could steer the genuine page fail it', async () => {
    const js = PAGE.get('app.js') as Buffer;
    const html = PAGE.get('index.html') as Buffer;
    const cases: [string, string, Route, RegExp][] = [
      [
        'app.js',
        `${ROOT}app.js`,
        file('app.js', js, { 'content-type': 'text/plain' }),
        /Content-Type/,
      ],
      ['app.js', `${ROOT}app.js`, file('app.js', js, { 'x-content-type-options': '' }), /nosniff/],
      ['app.js', `${ROOT}app.js`, file('app.js', js, { link: '<https://x>; rel=preload' }), /link/],
      ['/', ROOT, file('index.html', html, { refresh: '0; url=https://x' }), /refresh/],
      ['/', ROOT, file('index.html', html, { 'content-security-policy': '' }), /no Content-Sec/],
      [
        '/',
        ROOT,
        file('index.html', html, {
          'content-security-policy': CSP.replace("script-src 'self'", "script-src 'unsafe-inline'"),
        }),
        /looser than the app's \(script-src/,
      ],
      [
        'sw.js',
        `${ROOT}sw.js`,
        file('sw.js', PAGE.get('sw.js') as Buffer, {
          'content-security-policy': "default-src 'self'",
        }),
        /looser/,
      ],
    ];
    for (const [label, url, route, why] of cases) {
      const { code, out } = await run({ ...site(), [url]: route });
      assert.equal(code, 1, `${label} ${why}`);
      assert.match(lineFor(out, label), why);
    }
    // Two policies: browsers enforce both, so one as strict as the app's is enough.
    const both = file('index.html', html, { 'content-security-policy': `default-src *, ${CSP}` });
    assert.equal((await run({ ...site(), [ROOT]: both })).code, 0);
    // Content-Type compared without case or spaces.
    const loose = file('app.js', js, { 'content-type': 'Text/JavaScript;Charset=UTF-8' });
    assert.equal((await run({ ...site(), [`${ROOT}app.js`]: loose })).code, 0);
  });

  test('caching that outlives a fix is a warning, not a failure', async () => {
    const js = PAGE.get('app.js') as Buffer;
    const caching: Headers[] = [
      { 'cache-control': 'public, max-age=31536000, immutable' },
      { 'cache-control': '' },
      { 'cache-control': 'no-cache', expires: 'Fri, 01 Jan 2027 00:00:00 GMT' },
    ];
    for (const extra of caching) {
      const { code, out } = await run({ ...site(), [`${ROOT}app.js`]: file('app.js', js, extra) });
      assert.equal(code, 0, out);
      assert.match(out, /^warn {2}app\.js: browsers may keep it/m);
    }
    const { out } = await run(site());
    assert.doesNotMatch(out, /^warn/m);
  });

  test("under a base path: R's files there, and R without its slash a 301 to R", async () => {
    const root = 'https://example.org/tools/drop/';
    const bare = 'https://example.org/tools/drop';
    const good = { ...site(root), [bare]: reply(301, { location: '/tools/drop/' }) };
    const { code, out, seen } = await run(good, { url: bare });
    assert.equal(code, 0, out);
    assert.match(out, /^ok {4}\/tools\/drop → \/tools\/drop\/$/m);
    assert.ok(seen.some((s) => s.url === `${root}pow-worker.js`));
    for (const wrong of [
      reply(302, { location: '/tools/drop/' }),
      reply(301, { location: 'https://evil.example/tools/drop/' }),
      reply(200, {}, PAGE.get('index.html')),
      reply(404),
    ]) {
      const failed = await run({ ...good, [bare]: wrong }, { url: root });
      assert.equal(failed.code, 1, failed.out);
      assert.match(failed.out, /^FAIL {2}\/tools\/drop → \/tools\/drop\/: answers/m);
    }
  });

  test('port 80, if it answers, must redirect to R over HTTPS', async () => {
    const plain = 'http://drop.example.org/';
    const ok = await run({ ...site(), [plain]: reply(301, { location: ROOT }) });
    assert.equal(ok.code, 0);
    assert.match(ok.out, /^ok {4}port 80: redirects to https:\/\/drop\.example\.org\/$/m);
    assert.match((await run(site())).out, /^ok {4}port 80: it doesn't answer$/m);
    for (const wrong of [
      reply(200, {}, PAGE.get('index.html')),
      reply(301, { location: 'http://drop.example.org/' }),
      reply(301, { location: 'https://drop.example.org.evil.example/' }),
    ]) {
      const failed = await run({ ...site(), [plain]: wrong });
      assert.equal(failed.code, 1);
      assert.match(failed.out, /^FAIL {2}port 80: answers/m);
    }
    // Not on another port: port 80 isn't that server's.
    const other = await run(site('https://drop.example.org:8443/'), {
      url: 'https://drop.example.org:8443/',
    });
    assert.ok(!other.seen.some((s) => s.url.startsWith('http:')));
  });

  test('the URL: https, or http on this machine; nothing but a path', async () => {
    for (const url of [
      'http://drop.example.org/',
      'ftp://drop.example.org/',
      'https://user:pw@drop.example.org/',
      'https://drop.example.org/?x=1',
      'https://drop.example.org/#x',
      'drop.example.org',
    ]) {
      const { code, out, seen } = await run(site(), { url });
      assert.equal(code, 2, url);
      assert.match(out, /No check was made: this is not a pass\./);
      assert.equal(seen.length, 0, url);
    }
    const local = 'http://127.0.0.1:8080/';
    assert.equal((await run(site(local), { url: local })).code, 0);
  });

  test('out of reach is no check at all', async () => {
    const { code, out } = await run({});
    assert.equal(code, 2);
    assert.match(out, /out of reach.*\nNo check was made: this is not a pass\.$/s);
  });

  test('a malformed list at hand is no check', async () => {
    const { code, out, seen } = await run(site(), { list: 'nonsense\n' });
    assert.equal(code, 2);
    assert.match(out, /^list\.sha256: line 1/m);
    assert.equal(seen.length, 0);
  });
});

describe('checkPage in cover mode', () => {
  test('the cover passes with its settings filled, the app files skipped without the cookie', async () => {
    const { code, out, seen } = await run(site(ROOT, COVER), { list: COVER_LIST });
    assert.equal(code, 0, out);
    assert.match(out, /\(cover mode\)/);
    for (const name of ['assets/codec.js', 'assets/editor.css', 'save.js']) {
      assert.match(lineFor(out, name), /^skip .*cover cookie/);
      assert.ok(!seen.some((s) => s.url === `${ROOT}${name}`), name);
    }
    assert.match(
      out,
      /The cover at https:\/\/drop\.example\.org\/ is the page list\.sha256 lists\./,
    );
    assert.match(out, /put the cover cookie in CHECK_PAGE_COOKIE/);
  });

  test('with the cookie, the app files too; the cookie goes only to them, and never shows', async () => {
    const cookie = '__Host-sid=c2VjcmV0LXRva2Vu';
    const { code, out, seen } = await run(site(ROOT, COVER), { list: COVER_LIST, cookie });
    assert.equal(code, 0, out);
    assert.doesNotMatch(out, /^skip/m);
    assert.doesNotMatch(out, /c2VjcmV0/);
    const withCookie = new Set(seen.filter((s) => s.headers.cookie === cookie).map((s) => s.url));
    assert.deepEqual(
      [...withCookie].sort(),
      ['assets/codec.js', 'assets/editor.css', 'save.js'].map((n) => `${ROOT}${n}`),
    );
    const expired = await run(
      { ...site(ROOT, COVER), [`${ROOT}save.js`]: reply(404) },
      { list: COVER_LIST, cookie },
    );
    assert.equal(expired.code, 1);
    assert.match(lineFor(expired.out, 'save.js'), /expired cookie/);
  });

  test('the settings may hold only base64url, and the rest of the page must be the release', async () => {
    const bad = COVER_INDEX.replace(`${SETTINGS}"`, `${SETTINGS}x"><script>steal()</script><x a="`);
    const { code, out } = await run(
      { ...site(ROOT, COVER), [ROOT]: file('index.html', Buffer.from(bad)) },
      { list: COVER_LIST },
    );
    assert.equal(code, 1);
    assert.match(lineFor(out, '/'), /^FAIL /);
    const twice = await run(
      { ...site(ROOT, COVER), [ROOT]: file('index.html', Buffer.from(COVER_INDEX + COVER_INDEX)) },
      { list: COVER_LIST },
    );
    assert.match(lineFor(twice.out, '/'), /exactly one settings element/);
  });
});

describe('checkPage and releases', () => {
  test('the version /healthz reports picks the release, and what R serves picks its list', async () => {
    const page = await run(
      { ...site(), ...healthz('1.3.0'), ...github('v1.3.0') },
      { healthz: true },
    );
    assert.equal(page.code, 0, page.out);
    assert.match(
      page.out,
      /^Checking https:\/\/drop\.example\.org\/ against release v1\.3\.0's\.$/m,
    );
    assert.match(page.out, /The page at https:\/\/drop\.example\.org\/ is release v1\.3\.0's\./);
    assert.doesNotMatch(page.out, /newer release/);
    const cover = await run(
      { ...site(ROOT, COVER), ...healthz('1.3.0'), ...github('v1.3.0') },
      { healthz: true },
    );
    assert.equal(cover.code, 0, cover.out);
    assert.ok(cover.seen.some((s) => s.url.endsWith('/dead-drop-cover.sha256')));
    assert.match(cover.out, /The cover at .* is release v1\.3\.0's\./);
  });

  test('--release names it instead, and a newer release is mentioned', async () => {
    const { code, out, seen } = await run(
      { ...site(), ...github('v1.3.0', 'v1.4.0') },
      { release: 'v1.3.0' },
    );
    assert.equal(code, 0, out);
    assert.ok(!seen.some((s) => s.url.endsWith('/healthz')));
    assert.match(out, /A newer release exists: v1\.4\.0\.$/);
  });

  test('a version never released fails it; one without lists is no check', async () => {
    const never = await run(
      {
        ...site(),
        ...healthz('9.9.9'),
        [`${REPO}/releases/download/v9.9.9/dead-drop-page.sha256`]: reply(404),
        [`${REPO}/releases/tag/v9.9.9`]: reply(404),
      },
      { healthz: true },
    );
    assert.equal(never.code, 1);
    assert.match(never.out, /It claims v9\.9\.9, which was never released\./);
    const old = await run(
      { ...site(), ...healthz('1.2.0'), ...github('v1.2.0', 'v1.2.0', false) },
      { healthz: true },
    );
    assert.equal(old.code, 2);
    assert.match(
      old.out,
      /v1\.2\.0 predates page lists: .*\nNo check was made: this is not a pass\./,
    );
  });

  test('a version that is not one is a failure, and never reaches a URL', async () => {
    for (const version of [
      '../../../evil/v1',
      '1.2.3/../x',
      '1.2.3%2e%2e',
      '1.2.3-a\u0007b',
      '1.2.3\n',
      '1.2',
      'v1.2.3',
      '1.2.3+build',
      13,
    ]) {
      const { code, out, seen } = await run({ ...site(), ...healthz(version) }, { healthz: true });
      assert.equal(code, 1, String(version));
      assert.match(out, /^The instance reports an invalid version\.$/m);
      assert.ok(!out.includes(String(version)), 'never printed');
      assert.ok(!seen.some((s) => s.url.startsWith('https://github.com')), String(version));
    }
    for (const release of ['1.2.3', 'v1.2', 'v1.2.3/../../x']) {
      const { code, seen } = await run(site(), { release });
      assert.equal(code, 2, release);
      assert.equal(seen.length, 0);
    }
  });

  test('no version at /healthz (cover mode from afar) is no check', async () => {
    for (const routes of [
      { [`${ROOT}healthz`]: reply(200, {}, '{"ok":true}') },
      { [`${ROOT}healthz`]: reply(404) },
      { [`${ROOT}healthz`]: reply(200, {}, 'not json') },
    ]) {
      const { code, out } = await run({ ...site(), ...routes }, { healthz: true });
      assert.equal(code, 2);
      assert.match(out, /healthz shows no version .*give --release or --list/);
    }
  });

  test('GitHub is followed only to its asset hosts', async () => {
    const routes = github('v1.3.0');
    const elsewhere = 'https://evil.example/list';
    routes[`${REPO}/releases/download/v1.3.0/dead-drop-page.sha256`] = reply(302, {
      location: elsewhere,
    });
    routes[elsewhere] = reply(200, {}, PAGE_LIST);
    const { code, out, seen } = await run({ ...site(), ...routes }, { release: 'v1.3.0' });
    assert.equal(code, 2);
    assert.match(out, /GitHub redirected to https:\/\/evil\.example/);
    assert.ok(!seen.some((s) => s.url === elsewhere));
  });

  test("a release's list for the other page is no check", async () => {
    const routes = github('v1.3.0');
    routes[`${ASSET}/page?sig=x`] = reply(200, {}, COVER_LIST);
    const { code, out } = await run({ ...site(), ...routes }, { release: 'v1.3.0' });
    assert.equal(code, 2);
    assert.match(out, /lists another page/);
  });
});

describe('main', () => {
  test('usage errors are no check', async () => {
    for (const argv of [
      [],
      ['--release'],
      ['https://a.example/', '--release', 'v1.0.0', '--list', 'x'],
      ['https://a.example/', 'https://b.example/'],
      ['https://a.example/', '--verbose'],
    ]) {
      assert.equal(await main(argv, {}), 2, argv.join(' '));
    }
    assert.equal(await main(['https://a.example/', '--list', '/nonexistent/list'], {}), 2);
  });
});
