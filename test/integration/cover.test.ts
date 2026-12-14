/**
 * Cover mode (DD_COVER=on, M13): the root serves the cover's files; the app's own files answer only
 * a browser holding the cover cookie, which a session sets for a drop with files and a key check
 * for a valid key; everything else is the API or a 404. Without cover mode nothing of this shows.
 * The API's cover dialect and its PNG chunks (M14) are in cover-traffic.test.ts.
 */
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { COVER_PASS_PREFIX } from '../../server/domain/cover-pass.ts';
import { signToken } from '../../server/domain/secrets.ts';
import {
  COVER_API,
  COVER_APP_SCRIPT,
  COVER_APP_STYLES,
  COVER_DOWNLOAD_WORKER,
  PLAIN_API,
  type PublicConfig,
} from '../../shared/contract.ts';
import { base64urlDecode } from '../../shared/encoding.ts';
import { randomBytes } from '../../web/src/core/crypto.ts';
import { BlobSink, downloadFile } from '../../web/src/core/download.ts';
import { generateCode } from '../../web/src/core/password.ts';
import { solvePowInline } from '../../web/src/core/pow.ts';
import { DropSession } from '../../web/src/core/session.ts';
import { uploadFile } from '../../web/src/core/upload.ts';
import { CoverRequestFailed, type Fetch, openPicture } from '../../web/src/cover/open.ts';
import { addKeyWithCli, runKeys } from '../helpers/cli.ts';
import { TestClock } from '../helpers/clock.ts';
import {
  APP_FILES,
  COVERED_FILES,
  cookieOf,
  get,
  keyCheck,
  rawSession,
  seedPage,
} from '../helpers/cover.ts';
import {
  assertLogsFree,
  begin,
  clientFor,
  complete,
  configOf,
  openDrop,
  publish,
  sendChunks,
} from '../helpers/drops.ts';
import { rawRequest, startTestServer, type TestServer } from '../helpers/server.ts';

const SIX_HOURS = 6 * 3_600_000;

describe('cover mode', () => {
  const clock = new TestClock();
  let server: TestServer;
  let key: string;
  let withFiles: string;
  const sent: string[] = [];
  before(async () => {
    server = await startTestServer({ clock, env: { DD_COVER: 'on' }, setup: seedPage });
    key = (await addKeyWithCli(server.dataDir, 'cover')).key;
    await server.services.keys.reload(); // not the 50 ms poll: CI's runners outpace it
    const drop = await openDrop(server);
    await publish(drop, key, 1000);
    withFiles = drop.password;
    sent.push(key, withFiles, drop.session.keys.lookupId, drop.session.ticket);
  });
  after(() => server.close());

  test('without the cookie: the cover at the root, the API, and 404s for the rest', async () => {
    const unknown = await get(server, '/nothing.js');
    assert.equal(unknown.status, 404);
    for (const path of ['/', '/index.html']) {
      const page = await get(server, path);
      assert.equal(page.status, 200, path);
      assert.ok(page.body.startsWith('<title>COVER PAGE</title><meta name="settings"'), path);
    }
    assert.equal((await get(server, '/compress.js')).body, '/* COVER SCRIPT */');
    const paths = [...APP_FILES, ...COVERED_FILES, '/cover/index.html', '/cover/compress.js'];
    for (const path of paths) {
      const response = await get(server, path);
      assert.equal(response.status, 404, path);
      assert.equal(response.body, unknown.body, path);
      assert.equal(response.headers['content-type'], unknown.headers['content-type'], path);
    }
    const config: PublicConfig = await configOf(server);
    assert.equal(config.version, undefined);
    assert.ok(!JSON.stringify(config).includes('0.0.0-test'));
  });

  test('/healthz answers the machine itself only, as /status does', async () => {
    const local = await get(server, '/healthz');
    assert.equal(local.status, 200);
    assert.equal(JSON.parse(local.body).ok, true);
    const proxied = await rawRequest(server.url, 'GET', '/healthz', { 'x-real-ip': '203.0.113.9' });
    assert.equal(proxied.status, 404);
    assert.equal(proxied.body, (await get(server, '/nothing.js')).body);
  });

  test('a session sets the cookie for a drop with files, never for an empty one', async () => {
    assert.equal(cookieOf(await rawSession(server, generateCode())), undefined);

    const opened = await rawSession(server, withFiles);
    assert.equal(opened.status, 200);
    const [set] = opened.headers['set-cookie'] ?? [];
    assert.match(
      set ?? '',
      /^__Host-sid=c1\.[\w-]+\.[\w-]+; Path=\/; Max-Age=21600; HttpOnly; SameSite=Strict; Secure$/,
    );
    const cookie = cookieOf(opened) ?? '';
    for (const path of COVERED_FILES) {
      const file = await get(server, path, cookie);
      assert.equal(file.status, 200, path);
      assert.equal(file.headers['cache-control'], 'no-store', path);
      assert.equal(file.headers.etag, undefined, path);
    }
    assert.equal(
      (await get(server, `/${COVER_APP_SCRIPT}`, cookie)).body,
      'export const app = "APP SCRIPT";',
    );
    assert.equal((await get(server, `/${COVER_APP_STYLES}`, cookie)).body, '/* APP STYLES */');
    assert.equal(
      (await get(server, `/${COVER_DOWNLOAD_WORKER}`, cookie)).body,
      '/* APP DOWNLOAD WORKER */',
    );
    // Nothing answers to the app's own names, and its page is never served: the cover's is the
    // only one.
    for (const path of APP_FILES) assert.equal((await get(server, path, cookie)).status, 404, path);
    assert.ok((await get(server, '/index.html', cookie)).body.startsWith('<title>COVER PAGE'));
    assert.equal((await get(server, '/cover/index.html', cookie)).status, 404);
    sent.push(cookie.slice(cookie.indexOf('=') + 1));
  });

  test('a drop whose only file was downloaded to burn is as good as empty', async () => {
    const drop = await openDrop(server);
    const { uploadId } = await begin(drop, key, 10, { burn: true });
    await sendChunks(drop, uploadId, 10);
    const file = await complete(drop, key, uploadId);
    assert.ok(cookieOf(await rawSession(server, drop.password)));
    await drop.session.withTicket((t) => drop.api.claim(t, file.id));
    assert.equal(cookieOf(await rawSession(server, drop.password)), undefined);
    sent.push(drop.password, drop.session.keys.lookupId, drop.session.ticket);
  });

  test('a page served over plain HTTP gets the cookie without Secure, and it works', async () => {
    const origin = { origin: server.url.replace(/\/$/, '') };
    const [set] = (await rawSession(server, withFiles, origin)).headers['set-cookie'] ?? [];
    assert.match(
      set ?? '',
      /^sid=c1\.[\w-]+\.[\w-]+; Path=\/; Max-Age=21600; HttpOnly; SameSite=Strict$/,
    );
    const cookie = set?.split(';')[0] ?? '';
    assert.equal((await get(server, `/${COVER_APP_SCRIPT}`, cookie)).status, 200);
    // Other cookies around it don't matter.
    assert.equal((await get(server, `/${COVER_APP_SCRIPT}`, `a=1; ${cookie}; b=2`)).status, 200);
  });

  test('a key check sets the cookie for a valid key only', async () => {
    const valid = await keyCheck(server, key);
    assert.equal(valid.status, 200);
    assert.equal((await get(server, `/${COVER_APP_SCRIPT}`, cookieOf(valid))).status, 200);

    const { key: revoked } = await addKeyWithCli(server.dataDir, 'revoked');
    assert.equal((await runKeys(server.dataDir, ['revoke', 'revoked'])).code, 0);
    sent.push(revoked);
    await server.services.keys.reload();
    for (const refused of [revoked, `ddk_${'A'.repeat(43)}`]) {
      const response = await keyCheck(server, refused);
      assert.equal(response.status, 403, refused);
      assert.equal(response.headers['set-cookie'], undefined);
    }
  });

  test('a forged, tampered, expired or other token is no cookie', async () => {
    const cookie = cookieOf(await keyCheck(server, key)) ?? '';
    const token = cookie.slice(cookie.indexOf('=') + 1);
    const flipped = `${token.slice(0, -2)}${token.at(-2) === 'A' ? 'B' : 'A'}${token.at(-1)}`;
    const forged = signToken(COVER_PASS_PREFIX, new Uint8Array(32), { e: clock.now() + 60_000 });
    const otherPurpose = signToken('t1', server.services.secrets.coverKey, {
      e: clock.now() + 60_000,
    });
    const { ticket } = server.services.tickets.issue('a'.repeat(64));
    const script = `/${COVER_APP_SCRIPT}`;
    for (const value of [flipped, forged, otherPurpose, ticket, '', 'c1..']) {
      for (const name of ['__Host-sid', 'sid']) {
        assert.equal((await get(server, script, `${name}=${value}`)).status, 404, value);
      }
    }
    assert.equal((await get(server, script, `other=${token}`)).status, 404);

    assert.equal((await get(server, script, cookie)).status, 200);
    clock.advance(SIX_HOURS - 1);
    assert.equal((await get(server, script, cookie)).status, 200);
    clock.advance(1);
    assert.equal((await get(server, script, cookie)).status, 404);
  });

  test('logs never contain the key, the password, the lookup ID, the ticket or a cookie', () => {
    assertLogsFree(server, sent);
  });
});

describe('the cover page’s requests (web/src/cover/open.ts)', () => {
  let server: TestServer;
  let key: string;
  const sent: string[] = [];
  before(async () => {
    server = await startTestServer({ env: { DD_COVER: 'on' }, setup: seedPage });
    key = (await addKeyWithCli(server.dataDir, 'cover')).key;
    await server.services.keys.reload(); // not the 50 ms poll: CI's runners outpace it
    sent.push(key);
  });
  after(() => server.close());

  let config: PublicConfig;
  before(async () => {
    config = await configOf(server);
  });

  const options = (fetch?: Fetch) => ({
    root: server.appUrl,
    config,
    solvePow: solvePowInline,
    ...(fetch && { fetch }),
  });
  const keyBits = (text: string) => ({ kind: 'key', key: base64urlDecode(text.slice(4)) }) as const;

  test('a drop picture of a drop with files hands the app a session that reads them', async () => {
    const drop = await openDrop(server);
    const bytes = randomBytes(60_000);
    const source = new File([bytes], 'holiday.jpg', { type: 'image/jpeg', lastModified: 0 });
    const info = await uploadFile(drop.session, source, { key, ttlSeconds: 3600, burn: false });
    sent.push(drop.password, drop.session.keys.lookupId, drop.session.ticket, info.id);

    // A picture carries the code in its dashed form; the cover opens it as the app would.
    const entry = await openPicture({ kind: 'drop', code: drop.password }, options());
    assert.equal(entry?.kind, 'drop');
    if (entry?.kind !== 'drop') return;
    assert.equal(entry.keys.lookupId, drop.session.keys.lookupId);
    assert.equal(entry.config.version, undefined);
    sent.push(entry.session.ticket);

    const session = await DropSession.fromOpened(clientFor(server), entry.keys, entry.session);
    const [file] = session.files;
    assert.ok(file);
    let sink: BlobSink | undefined;
    let name = '';
    await downloadFile(session, file, (meta) => {
      name = meta.name;
      sink = new BlobSink(meta.type);
      return sink;
    });
    assert.equal(name, 'holiday.jpg');
    const blob = (sink as BlobSink | undefined)?.blob();
    assert.ok(blob && Buffer.from(await blob.arrayBuffer()).equals(Buffer.from(bytes)));
  });

  test('a valid key picture hands the app the key and what it may store', async () => {
    const entry = await openPicture(keyBits(key), options());
    assert.equal(entry?.kind, 'key');
    if (entry?.kind !== 'key') return;
    assert.equal(entry.key, key);
    assert.equal(entry.check.ok, true);
    assert.equal(entry.config.version, undefined);
  });

  test('an empty drop, a dead key or an unknown one is a miss', async () => {
    assert.equal(await openPicture({ kind: 'drop', code: generateCode() }, options()), null);
    const { key: revoked } = await addKeyWithCli(server.dataDir, 'revoked');
    assert.equal((await runKeys(server.dataDir, ['revoke', 'revoked'])).code, 0);
    sent.push(revoked);
    await server.services.keys.reload();
    assert.equal(await openPicture(keyBits(revoked), options()), null);
    assert.equal(await openPicture({ kind: 'key', key: randomBytes(32) }, options()), null);
  });

  test('a request that fails is no miss: the page asks to try again', async () => {
    const real: Fetch = (input, init) => fetch(input, init);
    const failing =
      (path: string, reply: () => Promise<Response>): Fetch =>
      (input, init) =>
        input.endsWith(path) ? reply() : real(input, init);
    const limited = () =>
      Promise.resolve(
        Response.json({ error: { code: 'RATE_LIMITED', message: 'slow down' } }, { status: 429 }),
      );
    const broken = () => Promise.resolve(new Response('<h1>502 Bad Gateway</h1>', { status: 502 }));
    const offline = () => Promise.reject(new TypeError('fetch failed'));
    const code = generateCode();

    const { routes } = COVER_API;
    for (const [path, reply, status] of [
      [routes.session, limited, 429],
      [routes.pow, broken, 502],
      [routes.session, offline, 0],
      [routes.keyCheck, limited, 429],
      [routes.keyCheck, broken, 502],
      [routes.keyCheck, offline, 0],
    ] as const) {
      const bits = path === routes.keyCheck ? keyBits(key) : ({ kind: 'drop', code } as const);
      await assert.rejects(openPicture(bits, options(failing(path, reply))), (err: unknown) => {
        assert.ok(err instanceof CoverRequestFailed, path);
        assert.equal(err.status, status, path);
        return true;
      });
    }
  });

  test('logs never contain the key, the password, the lookup ID, the ticket or a file id', () => {
    assertLogsFree(server, sent);
  });
});

describe('without cover mode', () => {
  let server: TestServer;
  before(async () => {
    server = await startTestServer({ setup: seedPage });
  });
  after(() => server.close());

  test('no cookie, the app at the root, the version in config, and no cover files', async () => {
    const { key } = await addKeyWithCli(server.dataDir, 'open');
    await server.services.keys.reload();
    const drop = await openDrop(server);
    await publish(drop, key, 1000);
    assert.equal((await rawSession(server, drop.password)).headers['set-cookie'], undefined);
    assert.equal((await keyCheck(server, key)).headers['set-cookie'], undefined);
    assert.equal((await get(server, '/')).body, '<title>APP PAGE</title>');
    assert.equal((await get(server, '/app.js')).status, 200);
    assert.equal((await get(server, '/cover/index.html')).status, 404);
    assert.equal((await get(server, '/compress.js')).status, 404);
    const config = JSON.parse((await get(server, PLAIN_API.config ?? '')).body) as PublicConfig;
    assert.equal(config.version, '0.0.0-test');
    const proxied = await rawRequest(server.url, 'GET', '/healthz', { 'x-real-ip': '203.0.113.9' });
    assert.equal(proxied.status, 200);
  });
});
