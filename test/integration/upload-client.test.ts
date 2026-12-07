/**
 * The browser's upload loop under a bad network: an instrumented fetch drops requests, loses
 * responses and fakes server errors between web/src/core/upload.ts and a real server. Checks
 * retries and backoff, giving up cleanly, cancellation, parallelism and ticket renewal.
 */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { API_PREFIX, CHUNK_SIZE, type ErrorBody } from '../../shared/contract.ts';
import { ApiClientError, type Fetch } from '../../web/src/core/api.ts';
import { type UploadOptions, uploadFile } from '../../web/src/core/upload.ts';
import { addKeyWithCli } from '../helpers/cli.ts';
import { TestClock } from '../helpers/clock.ts';
import { assertLogsFree, type Drop, dropSecrets, openDrop, partFiles } from '../helpers/drops.ts';
import { startTestServer, type TestServer } from '../helpers/server.ts';

interface Call {
  readonly method: string;
  /** Path below /api/v1, e.g. `/uploads/<id>/chunks/0`. */
  readonly path: string;
  /** 1 for the first request with this method and path, 2 for the first retry… */
  readonly attempt: number;
}

/** What to do with a request: pass it on, fail it, fake a reply, or send it and lose the reply. */
type Fault = undefined | 'network' | 'lost' | Response;

class Wire {
  readonly calls: Call[] = [];
  maxInFlightPuts = 0;
  /** Delay before each chunk PUT is passed on, so concurrent PUTs overlap visibly. */
  putDelayMs = 0;
  /** Holds a request back until the returned promise settles. */
  hold: (call: Call) => Promise<void> | undefined = () => undefined;
  fault: (call: Call) => Fault = () => undefined;
  onResponse: (call: Call, res: Response) => void = () => undefined;
  private inFlightPuts = 0;
  private readonly attempts = new Map<string, number>();

  readonly fetch: Fetch = async (url, init) => {
    const method = init.method ?? 'GET';
    const path = new URL(url).pathname.slice(API_PREFIX.length);
    const id = `${method} ${path}`;
    const attempt = (this.attempts.get(id) ?? 0) + 1;
    this.attempts.set(id, attempt);
    const call: Call = { method, path, attempt };
    this.calls.push(call);
    const isPut = method === 'PUT';
    if (isPut) this.maxInFlightPuts = Math.max(this.maxInFlightPuts, ++this.inFlightPuts);
    try {
      if (isPut && this.putDelayMs > 0) await sleep(this.putDelayMs);
      await this.hold(call);
      const fault = this.fault(call);
      if (fault === 'network') throw new TypeError('fetch failed');
      if (fault instanceof Response) return fault;
      const res = await fetch(url, init);
      if (fault === 'lost') {
        await res.arrayBuffer();
        throw new TypeError('fetch failed');
      }
      this.onResponse(call, res);
      return res;
    } finally {
      if (isPut) this.inFlightPuts--;
    }
  };

  count(method: string, pattern: RegExp): number {
    return this.calls.filter((c) => c.method === method && pattern.test(c.path)).length;
  }
}

const CHUNK = /\/chunks\/(\d+)$/;
const chunkOf = (call: Call): number | undefined => {
  const match = CHUNK.exec(call.path);
  return call.method === 'PUT' && match ? Number(match[1]) : undefined;
};

function errorReply(status: number, code: string): Response {
  const body: ErrorBody = { error: { code: code as ErrorBody['error']['code'], message: code } };
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function file(size: number): File {
  return new File([randomBytes(size)], 'payload.bin', { lastModified: 0 });
}

describe('the upload client', () => {
  let server: TestServer;
  let key: string;
  const secrets: string[] = [];

  before(async () => {
    server = await startTestServer({
      setup: async (dir) => {
        key = (await addKeyWithCli(dir, 'alice')).key;
      },
    });
    secrets.push(key);
  });
  after(() => server.close());

  async function open(): Promise<{ drop: Drop; wire: Wire }> {
    const wire = new Wire();
    const drop = await openDrop(server, { fetch: wire.fetch });
    wire.calls.length = 0;
    return { drop, wire };
  }

  const options = (extra: Partial<UploadOptions> = {}): UploadOptions => ({
    key,
    ttlSeconds: 3600,
    burn: false,
    retryDelayMs: () => 1,
    ...extra,
  });

  async function settled(drop: Drop): Promise<void> {
    secrets.push(...dropSecrets(drop));
    assert.equal(server.services.uploads.active, 0, 'no upload left in progress');
    assert.deepEqual(await partFiles(server.dataDir), []);
  }

  test('keeps three chunks in flight (or as configured)', async () => {
    const { drop, wire } = await open();
    wire.putDelayMs = 50;
    const size = 3 * CHUNK_SIZE + 1;
    const info = await uploadFile(drop.session, file(size), options());
    assert.equal(info.size, size);
    assert.equal(wire.count('PUT', CHUNK), 4);
    assert.equal(wire.maxInFlightPuts, 3);

    const serial = await open();
    serial.wire.putDelayMs = 20;
    await uploadFile(serial.drop.session, file(size), options({ concurrency: 1 }));
    assert.equal(serial.wire.maxInFlightPuts, 1);
    await settled(drop);
    await settled(serial.drop);
  });

  test('retries network failures, lost replies and 5xx with backoff', async () => {
    const { drop, wire } = await open();
    const size = 2 * CHUNK_SIZE + 1;
    wire.fault = (call) => {
      const index = chunkOf(call);
      if (index === 0) {
        return [
          'network',
          new Response('<html>Bad Gateway</html>', { status: 502 }),
          errorReply(500, 'INTERNAL'),
        ][call.attempt - 1] as Fault;
      }
      if (index === 1 && call.attempt === 1) return 'lost'; // stored, but the 204 never arrives
      return undefined;
    };
    const delays: number[] = [];
    const info = await uploadFile(
      drop.session,
      file(size),
      options({
        retryDelayMs: (attempt) => {
          delays.push(attempt);
          return 1;
        },
      }),
    );
    assert.equal(info.size, size);
    assert.equal(wire.count('PUT', /\/chunks\/0$/), 4);
    assert.equal(wire.count('PUT', /\/chunks\/1$/), 2);
    assert.equal(wire.count('PUT', /\/chunks\/2$/), 1);
    assert.deepEqual(
      delays.sort((a, b) => a - b),
      [1, 1, 2, 3],
    );
    assert.equal(wire.count('DELETE', /^\/uploads\//), 0);
    secrets.push(info.id);
    await settled(drop);
  });

  test('gives up after the retries and releases the upload', async () => {
    const { drop, wire } = await open();
    wire.fault = (call) => (chunkOf(call) === 0 ? 'network' : undefined);
    const failure = uploadFile(drop.session, file(10), options());
    await assert.rejects(failure, (err) => err instanceof ApiClientError && err.code === 'NETWORK');
    assert.equal(wire.count('PUT', CHUNK), 4);
    assert.equal(wire.count('DELETE', /^\/uploads\/[\w-]{22}$/), 1);
    assert.deepEqual((await drop.session.refresh()).files, []);
    await settled(drop);
  });

  test('does not retry what a retry cannot fix', async () => {
    for (const [status, code] of [
      [400, 'BAD_CHUNK'],
      [403, 'KEY_INVALID'],
      [404, 'NOT_FOUND'],
      [507, 'DISK_LOW'],
    ] as const) {
      const { drop, wire } = await open();
      wire.fault = (call) => (chunkOf(call) === 0 ? errorReply(status, code) : undefined);
      await assert.rejects(
        uploadFile(drop.session, file(10), options()),
        (err) => err instanceof ApiClientError && err.code === code && err.status === status,
      );
      assert.equal(wire.count('PUT', CHUNK), 1, code);
      assert.equal(wire.count('DELETE', /^\/uploads\//), 1, code);
      await settled(drop);
    }
  });

  test('a bare 507 (e.g. from a proxy) is not retried either', async () => {
    const { drop, wire } = await open();
    wire.fault = (call) =>
      chunkOf(call) === 0 ? new Response('full', { status: 507 }) : undefined;
    await assert.rejects(
      uploadFile(drop.session, file(10), options()),
      (err) => err instanceof ApiClientError && err.code === 'UNEXPECTED' && err.status === 507,
    );
    assert.equal(wire.count('PUT', CHUNK), 1);
    await settled(drop);
  });

  test('cancels: stops sending, rejects with the abort reason, releases the upload', async () => {
    const { drop, wire } = await open();
    const controller = new AbortController();
    const reason = new Error('user cancelled');
    const failure = uploadFile(
      drop.session,
      file(2 * CHUNK_SIZE + 1),
      options({
        concurrency: 1,
        onProgress: ({ sentBytes }) => {
          if (sentBytes > 0) controller.abort(reason);
        },
        signal: controller.signal,
      }),
    );
    await assert.rejects(failure, (err) => err === reason);
    assert.equal(wire.count('PUT', CHUNK), 1);
    assert.equal(wire.count('DELETE', /^\/uploads\//), 1);
    await settled(drop);
  });

  test('an abort while a chunk is on the wire cancels that request too', async () => {
    const { drop, wire } = await open();
    const controller = new AbortController();
    wire.putDelayMs = 30;
    wire.fault = (call) => {
      if (chunkOf(call) === 0) controller.abort();
      return undefined;
    };
    await assert.rejects(
      uploadFile(drop.session, file(10), options({ signal: controller.signal })),
      (err) => err instanceof Error && err.name === 'AbortError',
    );
    assert.equal(wire.count('POST', /\/complete$/), 0);
    assert.equal(wire.count('DELETE', /^\/uploads\//), 1);
    await settled(drop);
  });

  test('an already aborted signal sends nothing', async () => {
    const { drop, wire } = await open();
    const reason = new Error('never mind');
    await assert.rejects(
      uploadFile(drop.session, file(10), options({ signal: AbortSignal.abort(reason) })),
      (err) => err === reason,
    );
    assert.deepEqual(wire.calls, []);
    await settled(drop);
  });

  test('logs never contain tickets, IDs or keys', () => {
    assert.match(server.logText(), /upload\.aborted/);
    assertLogsFree(server, secrets);
  });
});

describe('ticket renewal during uploads', () => {
  const clock = new TestClock();
  let server: TestServer;
  let key: string;
  const secrets: string[] = [];

  before(async () => {
    server = await startTestServer({
      clock,
      env: { DD_TICKET_TTL: '1m' },
      setup: async (dir) => {
        key = (await addKeyWithCli(dir, 'alice')).key;
      },
    });
    secrets.push(key);
  });
  after(() => server.close());

  const options = (): UploadOptions => ({ key, ttlSeconds: 3600, burn: false });

  test('an expired ticket is renewed before the upload starts', async () => {
    const wire = new Wire();
    const drop = await openDrop(server, { fetch: wire.fetch });
    const first = drop.session.ticket;
    secrets.push(...dropSecrets(drop));
    clock.advance(60_000);
    const info = await uploadFile(drop.session, file(10), options());
    assert.notEqual(drop.session.ticket, first);
    assert.equal(wire.count('POST', /^\/session$/), 2);
    assert.equal(wire.count('POST', /^\/uploads$/), 2); // rejected once, then accepted
    secrets.push(info.id, ...dropSecrets(drop));
  });

  test('chunks failing together on an expired ticket share one renewal', async () => {
    const wire = new Wire();
    const drop = await openDrop(server, { fetch: wire.fetch });
    secrets.push(...dropSecrets(drop));
    wire.putDelayMs = 20;
    wire.onResponse = (call) => {
      if (call.method === 'POST' && call.path === '/uploads') clock.advance(60_000);
    };
    const size = 2 * CHUNK_SIZE + 1;
    const info = await uploadFile(drop.session, file(size), options());
    assert.equal(info.size, size);
    assert.equal(wire.count('POST', /^\/session$/), 2);
    assert.equal(wire.count('PUT', CHUNK), 6); // each chunk: rejected once, then accepted
    secrets.push(info.id, ...dropSecrets(drop));
    assert.equal(server.services.uploads.active, 0);
  });

  test('a request that fails after the renewal retries with the new ticket, no second renewal', async () => {
    const wire = new Wire();
    const drop = await openDrop(server, { fetch: wire.fetch });
    secrets.push(...dropSecrets(drop));
    let renewed: () => void = () => undefined;
    const renewal = new Promise<void>((resolve) => {
      renewed = resolve;
    });
    wire.onResponse = (call) => {
      if (call.method === 'POST' && call.path === '/uploads') clock.advance(60_000);
      if (call.method === 'POST' && call.path === '/session') setTimeout(renewed, 20);
    };
    // Chunk 2 leaves with the old ticket but only reaches the server once the renewal is done.
    wire.hold = (call) => (chunkOf(call) === 2 && call.attempt === 1 ? renewal : undefined);
    const size = 2 * CHUNK_SIZE + 1;
    const info = await uploadFile(drop.session, file(size), options());
    assert.equal(info.size, size);
    assert.equal(wire.count('PUT', /\/chunks\/2$/), 2);
    assert.equal(wire.count('POST', /^\/session$/), 2);
    secrets.push(info.id, ...dropSecrets(drop));
  });

  test('logs never contain tickets, IDs or keys', () => {
    assert.match(server.logText(), /upload\.completed/);
    assertLogsFree(server, secrets);
  });
});
