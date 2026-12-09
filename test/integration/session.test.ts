/**
 * Opening a drop end to end: config → PoW → session → files, with the browser's own key
 * derivation and solver (web/src/core) talking to a real server.
 */
import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import { POW_TTL_MS } from '../../server/domain/pow.ts';
import { ServerSecrets } from '../../server/domain/secrets.ts';
import type {
  ErrorBody,
  FilesResponse,
  PowChallenge,
  PowSolution,
  PublicConfig,
  SessionResponse,
} from '../../shared/contract.ts';
import { ROUTES } from '../../shared/contract.ts';
import { base64urlDecode, base64urlEncode } from '../../shared/encoding.ts';
import { ApiClient, type Fetch } from '../../web/src/core/api.ts';
import { CryptoError, derivePasswordKeys } from '../../web/src/core/crypto.ts';
import { checkPassword, generateCode } from '../../web/src/core/password.ts';
import { solvePow, verifyPow } from '../../web/src/core/pow.ts';
import { DropSession } from '../../web/src/core/session.ts';
import { TestClock } from '../helpers/clock.ts';
import { sampleRecord, writeDropFile, writeInstanceFile } from '../helpers/fixtures.ts';
import { rawRequest, startTestServer, type TestServer } from '../helpers/server.ts';

const ITERATIONS = 100_000;

interface Reply<T = unknown> {
  readonly status: number;
  readonly headers: Headers;
  readonly body: T;
}

async function call<T = unknown>(
  server: TestServer,
  path: string,
  init: RequestInit = {},
): Promise<Reply<T>> {
  const res = await fetch(`${server.url}${path}`, init);
  const text = await res.text();
  return { status: res.status, headers: res.headers, body: (text ? JSON.parse(text) : null) as T };
}

const postJson = (body: unknown, headers: Record<string, string> = {}): RequestInit => ({
  method: 'POST',
  headers: { 'content-type': 'application/json', ...headers },
  body: typeof body === 'string' ? body : JSON.stringify(body),
});

const bearer = (ticket: string): RequestInit => ({
  headers: { authorization: `Bearer ${ticket}` },
});

function errorCode(reply: Reply): string | undefined {
  return (reply.body as ErrorBody | null)?.error?.code;
}

/** The drop secret of format v1, computed here from the instance secret alone (review L9). */
function expectedDropSecret(serverSecret: Uint8Array, lookupId: string): string {
  const subkey = createHmac('sha256', serverSecret).update('dead-drop/v1/drop-secret').digest();
  return createHmac('sha256', subkey).update(base64urlDecode(lookupId)).digest('base64url');
}

async function challenge(server: TestServer, headers: Record<string, string> = {}) {
  const reply = await call<PowChallenge>(server, ROUTES.pow, postJson({}, headers));
  assert.equal(reply.status, 200);
  return reply.body;
}

async function solved(server: TestServer): Promise<PowSolution> {
  const { token, difficulty } = await challenge(server);
  return { token, nonce: await solvePow(token, difficulty) };
}

async function lookupIdFor(password: string, kdf: { salt: string; iterations: number }) {
  const check = checkPassword(password);
  assert.ok(check.ok);
  const keys = await derivePasswordKeys(check.password, {
    iterations: kdf.iterations,
    salt: base64urlDecode(kdf.salt),
  });
  return keys.lookupId;
}

async function openSession(server: TestServer, lookupId: string) {
  return call<SessionResponse>(
    server,
    ROUTES.session,
    postJson({ lookupId, pow: await solved(server) }),
  );
}

describe('session flow', () => {
  const secret = randomBytes(32);
  const kdfSalt = base64urlEncode(randomBytes(16));
  const seededPassword = 'seeded drop password';
  const seeded = sampleRecord(Date.now(), { size: 1234, burn: true });
  /** Every secret-ish value the server saw; none may show up in its logs. */
  const sensitive: string[] = [];
  let server: TestServer;

  before(async () => {
    server = await startTestServer({
      env: { DD_SESSIONS_PER_IP_HOUR: '1000' },
      // Seed a drop on disk before startup, so it's found by the index rebuild.
      setup: async (dataDir) => {
        await writeInstanceFile(dataDir, {
          serverSecret: secret,
          kdfSalt,
          kdfIterations: ITERATIONS,
        });
        const lookupId = await lookupIdFor(seededPassword, {
          salt: kdfSalt,
          iterations: ITERATIONS,
        });
        const dropKey = new ServerSecrets(secret).dropKeyFor(base64urlDecode(lookupId));
        sensitive.push(lookupId, dropKey);
        await writeDropFile(dataDir, dropKey, seeded);
      },
    });
  });

  after(() => server.close());

  test('public config carries the deployment KDF parameters', async () => {
    const { status, headers, body } = await call<PublicConfig>(server, ROUTES.config);
    assert.equal(status, 200);
    assert.equal(headers.get('cache-control'), 'no-store');
    assert.equal(body.formatVersion, 1);
    assert.deepEqual(body.kdf, { name: 'PBKDF2-SHA256', iterations: ITERATIONS, salt: kdfSalt });
    assert.deepEqual(body.pow, { difficulty: 8 });
    assert.equal(body.uploadsEnabled, false);
  });

  test('the right password opens the seeded drop', async () => {
    const config = (await call<PublicConfig>(server, ROUTES.config)).body;
    const lookupId = await lookupIdFor(seededPassword, config.kdf);
    const session = await openSession(server, lookupId);
    assert.equal(session.status, 200);
    sensitive.push(session.body.ticket, session.body.dropSecret);
    assert.equal(session.body.dropSecret, expectedDropSecret(secret, lookupId));
    assert.deepEqual(session.body.files, [
      {
        id: seeded.id,
        size: 1234,
        fileSalt: seeded.fileSalt,
        meta: seeded.meta,
        burn: true,
        createdAt: seeded.createdAt,
        expiresAt: seeded.expiresAt,
        claimed: false,
      },
    ]);
    assert.deepEqual(session.body.usage, { files: 1, bytes: 1234 });
    // Records carry nothing the client didn't send: no key ID, no claim time.
    assert.ok(!('keyId' in (session.body.files[0] ?? {})));

    const files = await call<FilesResponse>(server, ROUTES.files, bearer(session.body.ticket));
    assert.equal(files.status, 200);
    assert.deepEqual(files.body, { files: session.body.files, usage: session.body.usage });
  });

  test('any other password opens an empty drop, indistinguishable from a fresh one', async () => {
    const lookupId = await lookupIdFor('some other password', {
      salt: kdfSalt,
      iterations: ITERATIONS,
    });
    sensitive.push(lookupId);
    const session = await openSession(server, lookupId);
    assert.equal(session.status, 200);
    sensitive.push(session.body.ticket, session.body.dropSecret);
    assert.equal(session.body.dropSecret, expectedDropSecret(secret, lookupId));
    assert.deepEqual(session.body.files, []);
    assert.deepEqual(session.body.usage, { files: 0, bytes: 0 });
  });

  test('every session of a drop brings the same drop secret, and other drops another', async () => {
    const lookupId = base64urlEncode(randomBytes(32));
    const first = await openSession(server, lookupId);
    const second = await openSession(server, lookupId);
    const other = await openSession(server, base64urlEncode(randomBytes(32)));
    sensitive.push(first.body.dropSecret, other.body.dropSecret);
    assert.equal(base64urlDecode(first.body.dropSecret).length, 32);
    assert.equal(second.body.dropSecret, first.body.dropSecret);
    assert.notEqual(second.body.ticket, first.body.ticket);
    assert.notEqual(other.body.dropSecret, first.body.dropSecret);
    // Not the drop key (the folder name) in another encoding, nor any other subkey's output.
    const dropKey = new ServerSecrets(secret).dropKeyFor(base64urlDecode(lookupId));
    assert.notEqual(Buffer.from(base64urlDecode(first.body.dropSecret)).toString('hex'), dropKey);
  });

  test('a session reply without a usable drop secret opens nothing (an older server)', async () => {
    const check = checkPassword(generateCode());
    assert.ok(check.ok);
    for (const dropSecret of [undefined, 42, 'not base64!', base64urlEncode(randomBytes(31))]) {
      let replied = false;
      const rewrite: Fetch = async (input, init) => {
        const res = await fetch(input, init);
        if (!String(input).endsWith(ROUTES.session)) return res;
        const real = (await res.json()) as SessionResponse;
        sensitive.push(real.ticket, real.dropSecret);
        replied = true;
        return new Response(JSON.stringify({ ...real, dropSecret }), {
          status: res.status,
          headers: { 'content-type': 'application/json' },
        });
      };
      const api = new ApiClient({ baseUrl: server.appUrl, fetch: rewrite });
      await assert.rejects(
        DropSession.open(api, await api.config(), check.password),
        (err: unknown) => err instanceof CryptoError && err.code === 'BAD_PARAMS',
        String(dropSecret),
      );
      assert.ok(replied, 'the server did answer');
    }
  });

  test('a solved challenge opens exactly one session', async () => {
    const lookupId = base64urlEncode(randomBytes(32));
    const pow = await solved(server);
    assert.equal((await call(server, ROUTES.session, postJson({ lookupId, pow }))).status, 200);
    const replay = await call(server, ROUTES.session, postJson({ lookupId, pow }));
    assert.equal(replay.status, 400);
    assert.equal(errorCode(replay), 'POW_INVALID');
  });

  test('a wrong nonce or a foreign token is refused', async () => {
    const lookupId = base64urlEncode(randomBytes(32));
    const { token, difficulty } = await challenge(server);
    let nonce = 0;
    while (verifyPow(token, nonce, difficulty)) nonce++; // first nonce that does NOT solve it
    const wrong = await call(server, ROUTES.session, postJson({ lookupId, pow: { token, nonce } }));
    assert.equal(errorCode(wrong), 'POW_INVALID');
    const forged = await call(
      server,
      ROUTES.session,
      postJson({ lookupId, pow: { token: 'p1.e30.AAAA', nonce: 0 } }),
    );
    assert.equal(errorCode(forged), 'POW_INVALID');
  });

  test('requests without a valid ticket get 401', async () => {
    const pow = await challenge(server);
    const cases: RequestInit[] = [
      {},
      { headers: { authorization: 'Bearer ' } },
      { headers: { authorization: 'Basic dXNlcjpwYXNz' } },
      bearer('t1.e30.AAAA'),
      bearer(pow.token),
    ];
    const lookupId = base64urlEncode(randomBytes(32));
    const { ticket } = (await openSession(server, lookupId)).body;
    sensitive.push(ticket);
    const last = ticket.at(-1) === 'A' ? 'B' : 'A';
    cases.push(bearer(`${ticket.slice(0, -1)}${last}`));
    for (const init of cases) {
      const reply = await call(server, ROUTES.files, init);
      assert.equal(reply.status, 401);
      assert.equal(errorCode(reply), 'TICKET_INVALID');
    }
  });

  describe('request validation', () => {
    const goodId = base64urlEncode(randomBytes(32));
    const pow = { token: 'p1.e30.AAAA', nonce: 0 };
    const cases: [string, RequestInit, number, string][] = [
      [
        'not JSON content',
        { ...postJson({ lookupId: goodId, pow }), headers: { 'content-type': 'text/plain' } },
        400,
        'BAD_REQUEST',
      ],
      ['malformed JSON', postJson('{"lookupId":'), 400, 'BAD_REQUEST'],
      ['an array', postJson([]), 400, 'BAD_REQUEST'],
      ['no lookupId', postJson({ pow }), 400, 'BAD_REQUEST'],
      ['a short lookupId', postJson({ lookupId: goodId.slice(1), pow }), 400, 'BAD_REQUEST'],
      // 43 chars, but the last one has bits set that 32 bytes can't produce.
      [
        'a non-canonical lookupId',
        postJson({ lookupId: `${'A'.repeat(42)}B`, pow }),
        400,
        'BAD_REQUEST',
      ],
      ['no PoW', postJson({ lookupId: goodId }), 400, 'BAD_REQUEST'],
      [
        'a negative nonce',
        postJson({ lookupId: goodId, pow: { ...pow, nonce: -1 } }),
        400,
        'BAD_REQUEST',
      ],
      [
        'a huge body',
        postJson({ lookupId: goodId, pow, pad: 'x'.repeat(5000) }),
        413,
        'PAYLOAD_TOO_LARGE',
      ],
    ];
    for (const [name, init, status, code] of cases) {
      test(`rejects ${name}`, async () => {
        const reply = await call(server, ROUTES.session, init);
        assert.equal(reply.status, status);
        assert.equal(errorCode(reply), code);
      });
    }

    test('rejects an oversized chunked body (no Content-Length)', async () => {
      const reply = await rawRequest(
        server.url,
        'POST',
        ROUTES.session,
        { 'content-type': 'application/json', 'transfer-encoding': 'chunked' },
        JSON.stringify({ pad: 'x'.repeat(5000) }),
      );
      assert.equal(reply.status, 413);
      assert.equal(JSON.parse(reply.body).error.code, 'PAYLOAD_TOO_LARGE');
    });

    test('wrong methods get 405 with Allow', async () => {
      const reply = await call(server, ROUTES.session);
      assert.equal(reply.status, 405);
      assert.equal(reply.headers.get('allow'), 'POST');
      assert.equal(errorCode(reply), 'METHOD_NOT_ALLOWED');
      assert.equal((await call(server, ROUTES.files, { method: 'POST' })).status, 405);
    });
  });

  // Last, so it covers every request above (node:test runs a suite's tests in order).
  test('logs never contain lookup IDs, drop keys or tickets', () => {
    const logs = server.logText();
    assert.match(logs, /session\.opened/, 'the privacy check must not be vacuous');
    assert.ok(sensitive.length >= 10);
    for (const value of sensitive) assert.ok(!logs.includes(value), 'a secret value was logged');
  });
});

describe('expiry (injected clock)', () => {
  const clock = new TestClock(Date.now());
  let server: TestServer;
  before(async () => {
    server = await startTestServer({ clock });
  });
  after(() => server.close());

  test('a challenge solved too late is refused', async () => {
    const pow = await solved(server);
    clock.advance(POW_TTL_MS + 60_000);
    const reply = await call(
      server,
      ROUTES.session,
      postJson({ lookupId: base64urlEncode(randomBytes(32)), pow }),
    );
    assert.equal(reply.status, 400);
    assert.equal(errorCode(reply), 'POW_INVALID');
  });

  test('tickets stop working after the ticket TTL', async () => {
    const session = await openSession(server, base64urlEncode(randomBytes(32)));
    assert.equal(session.body.expiresAt, clock.now() + 6 * 3_600_000);
    clock.advance(6 * 3_600_000 - 1000);
    assert.equal((await call(server, ROUTES.files, bearer(session.body.ticket))).status, 200);
    clock.advance(1000);
    const expired = await call(server, ROUTES.files, bearer(session.body.ticket));
    assert.equal(expired.status, 401);
    assert.equal(errorCode(expired), 'TICKET_INVALID');
  });
});

describe('a global budget for opening empty drops (review M6)', () => {
  const secret = randomBytes(32);
  const kdfSalt = base64urlEncode(randomBytes(16));
  const sensitive: string[] = [];
  let withFiles = '';
  let server: TestServer;

  before(async () => {
    server = await startTestServer({
      // 6 an hour is one empty-drop open in the 10-minute window.
      env: { DD_EMPTY_OPENS_PER_HOUR: '6', DD_SESSIONS_PER_IP_HOUR: '1000' },
      setup: async (dataDir) => {
        await writeInstanceFile(dataDir, {
          serverSecret: secret,
          kdfSalt,
          kdfIterations: ITERATIONS,
        });
        withFiles = await lookupIdFor('a drop with a file', {
          salt: kdfSalt,
          iterations: ITERATIONS,
        });
        const dropKey = new ServerSecrets(secret).dropKeyFor(base64urlDecode(withFiles));
        sensitive.push(withFiles, dropKey);
        await writeDropFile(dataDir, dropKey, sampleRecord(Date.now(), { size: 10 }));
      },
    });
  });
  after(() => server.close());

  test('past it, each doubling of the rate makes new challenges a bit harder', async () => {
    // A drop with files opens as often as people like.
    for (let i = 0; i < 3; i++) {
      const opened = await openSession(server, withFiles);
      assert.equal(opened.body.files.length, 1);
      sensitive.push(opened.body.ticket);
    }
    assert.equal((await challenge(server)).difficulty, 8);

    // Empty drops: one is the budget, two are twice it, three three times. Each open solves
    // the challenge it is given, so the harder ones are answered too.
    for (const difficulty of [8, 9, 10]) {
      const lookupId = base64urlEncode(randomBytes(32));
      const opened = await openSession(server, lookupId);
      assert.equal(opened.status, 200);
      assert.deepEqual(opened.body.files, []);
      sensitive.push(lookupId, opened.body.ticket);
      assert.equal((await challenge(server)).difficulty, difficulty);
    }
    assert.deepEqual(
      server.logs.filter((l) => l.event === 'pow.surge').map((l) => [l.level, l.bits]),
      [
        ['warn', 1],
        ['warn', 2],
      ],
    );
    // The public config still names the floor.
    const config = await call<PublicConfig>(server, ROUTES.config);
    assert.deepEqual(config.body.pow, { difficulty: 8 });
  });

  test('logs never contain lookup IDs, drop keys or tickets', () => {
    const logs = server.logText();
    assert.match(logs, /pow\.surge/, 'the privacy check must not be vacuous');
    for (const value of sensitive) assert.ok(!logs.includes(value), 'a secret value was logged');
  });
});

describe('rate limits', () => {
  // Junk session requests are enough: the limit applies before the body is even read.
  const attempt = (server: TestServer, realIp?: string) =>
    call(server, ROUTES.session, postJson({}, realIp ? { 'x-real-ip': realIp } : {}));

  describe('behind a trusted proxy (127.0.0.1 is trusted by default)', () => {
    let server: TestServer;
    before(async () => {
      server = await startTestServer({ env: { DD_SESSIONS_PER_IP_HOUR: '3' } });
    });
    after(() => server.close());

    test('429 with Retry-After once a client spends its hourly budget', async () => {
      for (let i = 0; i < 3; i++) assert.equal((await attempt(server, '203.0.113.10')).status, 400);
      const limited = await attempt(server, '203.0.113.10');
      assert.equal(limited.status, 429);
      assert.equal(errorCode(limited), 'RATE_LIMITED');
      assert.equal(limited.headers.get('retry-after'), '1200'); // 3/h → a token every 20 min
      // Another client behind the same proxy is unaffected.
      assert.equal((await attempt(server, '203.0.113.11')).status, 400);
    });

    test('IPv6 clients share a budget per /64', async () => {
      for (let i = 1; i <= 3; i++) await attempt(server, `2001:db8:1:2::${i}`);
      assert.equal((await attempt(server, '2001:db8:1:2:ffff::9')).status, 429);
      assert.equal((await attempt(server, '2001:db8:1:3::1')).status, 400);
    });

    test('the /56 and /48 around a /64 have budgets of their own: 4× and 16×', async () => {
      // 3 per /64, so 12 per /56 and 48 per /48: four /64s fill a /56, four /56s the /48.
      const at = (n56: number, n64: number) => `2001:db8:77:${(n56 * 256 + n64).toString(16)}::1`;
      for (let n56 = 0; n56 < 4; n56++) {
        for (let n64 = 0; n64 < 4; n64++) {
          for (let i = 0; i < 3; i++)
            assert.equal((await attempt(server, at(n56, n64))).status, 400);
        }
        assert.equal((await attempt(server, at(n56, 4))).status, 429, `/56 number ${n56} is full`);
      }
      assert.equal((await attempt(server, at(4, 0))).status, 429, 'the /48 is full');
      assert.equal((await attempt(server, '2001:db8:78::1')).status, 400, 'the next /48 is not');
    });

    test('challenges have their own, larger budget', async () => {
      const ip = { 'x-real-ip': '198.51.100.20' };
      for (let i = 0; i < 12; i++) await challenge(server, ip);
      const limited = await call(server, ROUTES.pow, postJson({}, ip));
      assert.equal(limited.status, 429);
      assert.equal(limited.headers.get('retry-after'), '300');
    });

    test('rate-limit logs name the bucket, never the client', () => {
      server.services.rateLog.flush(); // refusals are logged once a minute, with a count
      const logs = server.logText();
      assert.match(logs, /"event":"rate\.limited","bucket":"session","count":\d+\}/);
      assert.doesNotMatch(logs, /203\.0\.113|2001:db8|198\.51\.100|127\.0\.0\.1/);
    });
  });

  describe('with no trusted proxies', () => {
    let server: TestServer;
    before(async () => {
      server = await startTestServer({
        env: { DD_SESSIONS_PER_IP_HOUR: '3', DD_TRUSTED_PROXIES: '' },
      });
    });
    after(() => server.close());

    test('a spoofed X-Real-IP does not buy a fresh budget', async () => {
      for (let i = 0; i < 3; i++) await attempt(server, `203.0.113.${i}`);
      assert.equal((await attempt(server, '203.0.113.99')).status, 429);
      assert.equal((await attempt(server)).status, 429);
    });
  });
});
