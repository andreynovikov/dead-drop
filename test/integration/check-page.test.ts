/**
 * The page check (M15, scripts/check-page.ts) against the real server, through TLS proxies as a
 * real install has in front: HTTP/2 with brotli, and HTTP/1.1 with gzip. A pass in each mode, at
 * the root and under a base path; a changed byte, a missing file and an endless body fail it; a
 * certificate it can't trust is no check at all; and a URL's query, which GitHub's download links
 * sign, goes with the request over either protocol.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import * as http from 'node:http';
import * as http2 from 'node:http2';
import * as https from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { after, before, describe, test } from 'node:test';
import * as zlib from 'node:zlib';
import { checkPage, networkRequests } from '../../scripts/check-page.ts';
import { pageLists } from '../../scripts/page-lists.ts';
import { addKeyWithCli } from '../helpers/cli.ts';
import { cookieOf, keyCheck } from '../helpers/cover.ts';
import { startTestServer, type TestServer } from '../helpers/server.ts';

/** A whole page, stand-ins for web/dist: every file each list names. */
const PAGE: Record<string, string> = {
  'index.html': '<!doctype html><title>APP PAGE</title>\n',
  'styles.css': '/* APP STYLES */\n',
  'app.js': 'export const app = "APP SCRIPT";\n',
  'favicon.svg': '<svg><!-- APP LOGO --></svg>\n',
  'sw.js': '/* APP DOWNLOAD WORKER */\n',
  'pow-worker.js': '/* APP WORKER */\n',
  'favicon-open.svg': '<svg><!-- APP LOGO, OPEN --></svg>\n',
  'favicon-transfer.svg': '<svg><!-- APP LOGO, TRANSFER --></svg>\n',
  'cover/index.html': '<title>COVER PAGE</title><meta name="settings" content="" />\n',
  'cover/compress.css': '/* COVER STYLES */\n',
  'cover/compress.js': '/* COVER SCRIPT */\n',
  'cover/icon.svg': '<svg><!-- COVER LOGO --></svg>\n',
  'cover/worker.js': '/* APP WORKER */\n',
};

const seed =
  (changes: Record<string, string | null> = {}) =>
  async (dataDir: string): Promise<void> => {
    const web = join(dataDir, 'web');
    await mkdir(join(web, 'cover'), { recursive: true });
    for (const [name, text] of Object.entries({ ...PAGE, ...changes })) {
      if (text !== null) await writeFile(join(web, name), text);
    }
  };

let tls = { key: '', cert: '' };
let tlsDir = '';
before(async () => {
  tlsDir = await mkdtemp(join(tmpdir(), 'dead-drop-check-tls-'));
  const made = spawnSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'ec',
      '-pkeyopt',
      'ec_paramgen_curve:P-256',
      '-nodes',
      '-days',
      '1',
      '-subj',
      '/CN=127.0.0.1',
      '-addext',
      'subjectAltName=IP:127.0.0.1',
      '-keyout',
      join(tlsDir, 'key.pem'),
      '-out',
      join(tlsDir, 'cert.pem'),
    ],
    { encoding: 'utf8' },
  );
  assert.equal(made.status, 0, `openssl: ${made.stderr ?? made.error}`);
  tls = {
    key: await readFile(join(tlsDir, 'key.pem'), 'utf8'),
    cert: await readFile(join(tlsDir, 'cert.pem'), 'utf8'),
  };
});
after(() => rm(tlsDir, { recursive: true, force: true }));

const HOP_BY_HOP = ['connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'proxy-connection'];

interface Proxy {
  readonly url: string;
  /** TLS connections made to it. */
  connections(): number;
  close(): Promise<void>;
}

/**
 * A TLS proxy in front of `server`, as nginx is: HTTP/2 (offered by ALPN) or HTTP/1.1 only, and
 * compressing a 200 with `coding` when the client accepts it. `endless` paths get a body that
 * never ends.
 */
async function tlsProxy(
  server: TestServer,
  options: { h2: boolean; coding: 'br' | 'gzip'; endless?: string },
): Promise<Proxy> {
  // HTTP/2's compatibility API has every member this uses.
  const handler = (req: http.IncomingMessage, res: http.ServerResponse) => {
    const path = req.url ?? '/';
    if (path === options.endless) {
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' });
      const chunk = Buffer.alloc(64 * 1024, 0x20);
      Readable.from(
        (function* () {
          for (;;) yield chunk;
        })(),
      ).pipe(res);
      return;
    }
    const headers = Object.fromEntries(
      Object.entries(req.headers).filter(([k]) => !k.startsWith(':') && !HOP_BY_HOP.includes(k)),
    );
    const upstream = http.request(
      new URL(path, server.url),
      { method: req.method, headers },
      (up) => {
        const out: http.OutgoingHttpHeaders = Object.fromEntries(
          Object.entries(up.headers).filter(([k]) => !HOP_BY_HOP.includes(k)),
        );
        const accepts = String(req.headers['accept-encoding'] ?? '').includes(options.coding);
        if (up.statusCode === 200 && accepts) {
          delete out['content-length'];
          out['content-encoding'] = options.coding;
          out.vary = 'Accept-Encoding';
          res.writeHead(200, out);
          const compress =
            options.coding === 'br' ? zlib.createBrotliCompress() : zlib.createGzip();
          up.pipe(compress).pipe(res);
        } else {
          res.writeHead(up.statusCode ?? 502, out);
          up.pipe(res);
        }
      },
    );
    upstream.on('error', () => res.destroy());
    req.pipe(upstream);
  };
  const server2 = options.h2
    ? http2.createSecureServer({ ...tls, allowHTTP1: true }, (req, res) =>
        handler(req as unknown as http.IncomingMessage, res as unknown as http.ServerResponse),
      )
    : https.createServer({ ...tls, ALPNProtocols: ['http/1.1'] }, handler);
  let connections = 0;
  server2.on('secureConnection', () => {
    connections++;
  });
  await new Promise<void>((resolve) => server2.listen(0, '127.0.0.1', resolve));
  const address = server2.address();
  assert.ok(address && typeof address === 'object');
  return {
    url: `https://127.0.0.1:${address.port}/`,
    connections: () => connections,
    close: () =>
      new Promise((resolve) => {
        if ('closeAllConnections' in server2) server2.closeAllConnections();
        server2.close(() => resolve());
      }),
  };
}

interface Run {
  readonly code: number;
  readonly out: string;
}

/** The check against `url` with the list of `mode` built from the server's own web folder. */
async function check(
  server: TestServer,
  url: string,
  mode: 'page' | 'cover',
  options: { cookie?: string; trust?: boolean } = {},
): Promise<Run> {
  const lists = await pageLists(join(server.dataDir, 'web'));
  const net = networkRequests(options.trust === false ? {} : { ca: tls.cert });
  const lines: string[] = [];
  try {
    const code = await checkPage({
      url,
      list: { text: lists[mode], name: `${mode}.sha256` },
      ...(options.cookie !== undefined && { cookie: options.cookie }),
      request: net.request,
      print: (line) => lines.push(line),
    });
    return { code, out: lines.join('\n') };
  } finally {
    net.close();
  }
}

/** The page as built, and the server and proxy around it, for one test. */
async function withSite(
  env: Record<string, string>,
  proxy: { h2: boolean; coding: 'br' | 'gzip'; endless?: string },
  body: (server: TestServer, proxy: Proxy) => Promise<void>,
  changes: Record<string, string | null> = {},
): Promise<void> {
  const server = await startTestServer({ env, setup: seed(changes) });
  const front = await tlsProxy(server, proxy);
  try {
    await body(server, front);
  } finally {
    await front.close();
    await server.close();
  }
}

describe('the page check against the server', () => {
  test('at the root, over HTTP/2 with brotli: a pass, on one connection as a browser makes', async () => {
    await withSite({}, { h2: true, coding: 'br' }, async (server, proxy) => {
      // The list comes from the folder the server reads; the proxy changes only the encoding.
      const { code, out } = await check(server, proxy.url, 'page');
      assert.equal(code, 0, out);
      assert.match(out, /^ok {4}app\.js$/m);
      assert.doesNotMatch(out, /^warn/m);
      assert.equal(proxy.connections(), 1);
    });
  });

  test('under a base path, over HTTP/1.1 with gzip: a pass, with the redirect to R', async () => {
    const env = { DD_BASE_PATH: '/tools/drop' };
    await withSite(env, { h2: false, coding: 'gzip' }, async (server, proxy) => {
      const { code, out } = await check(server, `${proxy.url}tools/drop`, 'page');
      assert.equal(code, 0, out);
      assert.match(out, /^ok {4}\/tools\/drop → \/tools\/drop\/$/m);
      assert.match(out, /^ok {4}pow-worker\.js$/m);
    });
  });

  test("cover mode with the cookie: a pass, the app's own files included", async () => {
    await withSite({ DD_COVER: 'on' }, { h2: true, coding: 'br' }, async (server, proxy) => {
      const { key } = await addKeyWithCli(server.dataDir, 'page-check');
      await server.services.keys.reload();
      const cookie = cookieOf(await keyCheck(server, key));
      assert.ok(cookie);
      const { code, out } = await check(server, proxy.url, 'cover', { cookie });
      assert.equal(code, 0, out);
      assert.match(out, /^ok {4}assets\/codec\.js$/m);
      assert.match(out, /^ok {4}save\.js$/m);
      assert.doesNotMatch(out, /^skip/m);
      assert.ok(!out.includes(cookie.split('=')[1] ?? cookie));
      // Without it, they go unchecked, and the report says so.
      const without = await check(server, proxy.url, 'cover');
      assert.equal(without.code, 0, without.out);
      assert.match(
        without.out,
        /^skip {2}assets\/codec\.js: it answers only to the cover cookie$/m,
      );
    });
  });

  test('the page list against a cover, or the cover list against the page, fails', async () => {
    await withSite({ DD_COVER: 'on' }, { h2: true, coding: 'br' }, async (server, proxy) => {
      assert.equal((await check(server, proxy.url, 'page')).code, 1);
    });
    await withSite({}, { h2: true, coding: 'br' }, async (server, proxy) => {
      assert.equal((await check(server, proxy.url, 'cover')).code, 1);
    });
  });

  test('a changed byte fails it', async () => {
    const lists = await (async () => {
      const dir = await mkdtemp(join(tmpdir(), 'dead-drop-check-genuine-'));
      try {
        await seed()(dir);
        return await pageLists(join(dir, 'web'));
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    })();
    const altered = { 'app.js': PAGE['app.js']?.replace('APP', 'APQ') ?? '' };
    await withSite(
      {},
      { h2: true, coding: 'br' },
      async (_server, proxy) => {
        const net = networkRequests({ ca: tls.cert });
        const lines: string[] = [];
        try {
          const code = await checkPage({
            url: proxy.url,
            list: { text: lists.page, name: 'page.sha256' },
            request: net.request,
            print: (line) => lines.push(line),
          });
          assert.equal(code, 1, lines.join('\n'));
          assert.match(lines.join('\n'), /^FAIL {2}app\.js: differs$/m);
        } finally {
          net.close();
        }
      },
      altered,
    );
  });

  test('a missing file fails it', async () => {
    await withSite({}, { h2: false, coding: 'gzip' }, async (server, proxy) => {
      const lists = await pageLists(join(server.dataDir, 'web'));
      await rm(join(server.dataDir, 'web', 'favicon.svg'));
      const net = networkRequests({ ca: tls.cert });
      const lines: string[] = [];
      try {
        const code = await checkPage({
          url: proxy.url,
          list: { text: lists.page, name: 'page.sha256' },
          request: net.request,
          print: (line) => lines.push(line),
        });
        assert.equal(code, 1);
        assert.match(lines.join('\n'), /^FAIL {2}favicon\.svg: 404 on a first visit$/m);
      } finally {
        net.close();
      }
    });
  });

  // A time limit of its own: without the cap, the check would read forever.
  test('a body that never ends is cut off at 8 MiB, and fails it', {
    timeout: 30_000,
  }, async () => {
    for (const h2 of [true, false]) {
      await withSite({}, { h2, coding: 'gzip', endless: '/app.js' }, async (server, proxy) => {
        const { code, out } = await check(server, proxy.url, 'page');
        assert.equal(code, 1, out);
        assert.match(out, /^FAIL {2}app\.js: over 8 MiB$/m);
      });
    }
  });

  test("a URL's query reaches the server over HTTP/2 and HTTP/1.1, as a signed download needs", async () => {
    // As GitHub's asset host refuses a file it hasn't cached without the signature (with a 618,
    // which Node can't send over HTTP/2).
    const handler = (req: http.IncomingMessage, res: http.ServerResponse) => {
      const signed = new URL(req.url ?? '/', 'https://x').searchParams.get('sig') === 'abc';
      res.writeHead(signed ? 200 : 403, { 'content-type': 'text/plain' });
      res.end(req.url);
    };
    for (const h2 of [true, false]) {
      const server = h2
        ? http2.createSecureServer({ ...tls, allowHTTP1: true }, (req, res) =>
            handler(req as unknown as http.IncomingMessage, res as unknown as http.ServerResponse),
          )
        : https.createServer({ ...tls, ALPNProtocols: ['http/1.1'] }, handler);
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const address = server.address();
      assert.ok(address && typeof address === 'object');
      const net = networkRequests({ ca: tls.cert });
      try {
        const url = new URL(`https://127.0.0.1:${address.port}/asset/list.sha256?sig=abc&se=1`);
        const reply = await net.request(url, { accept: '*/*' });
        assert.equal(reply.status, 200, `h2 ${h2}`);
        assert.equal(reply.body.toString(), '/asset/list.sha256?sig=abc&se=1');
      } finally {
        net.close();
        await new Promise<void>((resolve) => {
          if ('closeAllConnections' in server) server.closeAllConnections();
          server.close(() => resolve());
        });
      }
    }
  });

  test("a certificate it can't trust is no check, and says what to do behind a TLS proxy", async () => {
    await withSite({}, { h2: true, coding: 'br' }, async (server, proxy) => {
      const { code, out } = await check(server, proxy.url, 'page', { trust: false });
      assert.equal(code, 2);
      assert.match(out, /out of reach: .*certificate.*NODE_EXTRA_CA_CERTS/);
      assert.match(out, /No check was made: this is not a pass\.$/);
    });
  });
});
