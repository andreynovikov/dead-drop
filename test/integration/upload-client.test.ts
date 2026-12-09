/**
 * The browser's upload loop under a bad network: an instrumented fetch drops requests, loses
 * responses and fakes server errors between web/src/core/upload.ts and a real server. Checks
 * retries and backoff, giving up cleanly, cancellation, parallelism and ticket renewal.
 */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import { CHUNK_SIZE } from '../../shared/contract.ts';
import { ApiClientError } from '../../web/src/core/api.ts';
import { type UploadOptions, uploadFile } from '../../web/src/core/upload.ts';
import { addKeyWithCli } from '../helpers/cli.ts';
import { TestClock } from '../helpers/clock.ts';
import { assertLogsFree, type Drop, dropSecrets, openDrop, partFiles } from '../helpers/drops.ts';
import { startTestServer, type TestServer } from '../helpers/server.ts';
import {
  CHUNK_PATH as CHUNK,
  chunkOf,
  errorReply,
  type Fault,
  gate,
  rateLimited,
  Wire,
} from '../helpers/wire.ts';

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
    wire.chunkDelayMs = 50;
    const size = 3 * CHUNK_SIZE + 1;
    const info = await uploadFile(drop.session, file(size), options());
    assert.equal(info.size, size);
    assert.equal(wire.count('PUT', CHUNK), 4);
    assert.equal(wire.maxInFlightChunks, 3);

    const serial = await open();
    serial.wire.chunkDelayMs = 20;
    await uploadFile(serial.drop.session, file(size), options({ concurrency: 1 }));
    assert.equal(serial.wire.maxInFlightChunks, 1);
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

  test('a start or completion whose reply is lost is retried, and publishes one file', async () => {
    const { drop, wire } = await open();
    wire.fault = (call) => {
      if (call.method !== 'POST') return undefined;
      if (call.path === '/uploads') return call.attempt === 1 ? 'lost' : undefined;
      if (!call.path.endsWith('/complete')) return undefined;
      // Never reaches the app (a proxy's 502), then reaches it but the reply is lost.
      return [new Response('<html>Bad Gateway</html>', { status: 502 }), 'lost'][
        call.attempt - 1
      ] as Fault;
    };
    const info = await uploadFile(drop.session, file(10), options());
    assert.equal(wire.count('POST', /^\/uploads$/), 2);
    assert.equal(wire.count('POST', /\/complete$/), 3);
    assert.equal(wire.count('DELETE', /^\/uploads\//), 0);
    assert.deepEqual(
      (await drop.session.refresh()).files.map((f) => f.id),
      [info.id],
    );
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

  test('waits out a short rate limit on every request of an upload (review L13)', async () => {
    const { drop, wire } = await open();
    // The start, the chunk (twice) and the completion are each refused for a second.
    wire.fault = (call) => {
      const refuse =
        (call.method === 'POST' && call.attempt === 1) ||
        (chunkOf(call) !== undefined && call.attempt <= 2);
      return refuse ? rateLimited(1) : undefined;
    };
    const waited: number[] = [];
    const rateLimitDelayMs = (seconds: number) => {
      waited.push(seconds);
      return 1;
    };
    const info = await uploadFile(drop.session, file(10), options({ rateLimitDelayMs }));
    assert.equal(info.size, 10);
    assert.deepEqual(waited, [1, 1, 1, 1]);
    assert.equal(wire.count('POST', /^\/uploads$/), 2);
    assert.equal(wire.count('PUT', CHUNK), 3);
    assert.equal(wire.count('POST', /\/complete$/), 2);
    await settled(drop);
  });

  test('a rate limit that asks for longer fails the upload at once, and releases it', async () => {
    const { drop, wire } = await open();
    wire.fault = (call) => (chunkOf(call) === 0 ? rateLimited(60) : undefined);
    await assert.rejects(
      uploadFile(drop.session, file(10), options()),
      (err) =>
        err instanceof ApiClientError &&
        err.code === 'RATE_LIMITED' &&
        err.retryAfterSeconds === 60,
    );
    assert.equal(wire.count('PUT', CHUNK), 1);
    assert.equal(wire.count('DELETE', /^\/uploads\//), 1);
    await settled(drop);
  });

  test('a release that fails is retried with backoff', async () => {
    const { drop, wire } = await open();
    wire.fault = (call) => {
      if (chunkOf(call) === 0) return errorReply(400, 'BAD_CHUNK');
      return call.method === 'DELETE' && call.attempt < 3 ? 'network' : undefined;
    };
    await assert.rejects(uploadFile(drop.session, file(10), options()));
    assert.equal(wire.count('DELETE', /^\/uploads\//), 3);
    assert.ok(wire.calls.filter((c) => c.method === 'DELETE').every((c) => c.keepalive));
    await settled(drop);
  });

  test("a release that can't get through is kept, and sent again once back online", async () => {
    const { drop, wire } = await open();
    let offline = true;
    wire.fault = (call) => {
      if (chunkOf(call) === 0) return errorReply(400, 'BAD_CHUNK');
      return call.method === 'DELETE' && offline ? 'network' : undefined;
    };
    await assert.rejects(uploadFile(drop.session, file(10), options()));
    assert.equal(wire.count('DELETE', /^\/uploads\//), 4, 'the first try and 3 retries');
    assert.equal(server.services.uploads.active, 1, 'still reserved');
    offline = false;
    await drop.session.retryReleases(options());
    assert.equal(wire.count('DELETE', /^\/uploads\//), 5);
    await settled(drop);
    // Nothing is left to release.
    await drop.session.retryReleases(options());
    assert.equal(wire.count('DELETE', /^\/uploads\//), 5);
  });

  test('a page that goes away releases its running uploads, in requests that outlive it', async () => {
    const { drop, wire } = await open();
    const published = await uploadFile(drop.session, file(10), options());
    const held = gate();
    let chunkHeld!: () => void;
    const isHeld = new Promise<void>((resolve) => {
      chunkHeld = resolve;
    });
    wire.hold = (call) => {
      if (chunkOf(call) === undefined) return undefined;
      chunkHeld();
      return held.opened;
    };
    const running = uploadFile(drop.session, file(10), options());
    running.catch(() => undefined); // awaited below
    await isHeld;
    assert.equal(server.services.uploads.active, 1);

    drop.session.releaseOnExit();
    // Sent at once (nothing runs after pagehide), for the running upload only.
    const releases = wire.calls.filter((c) => c.method === 'DELETE');
    assert.equal(releases.length, 1);
    assert.equal(releases[0]?.keepalive, true);
    assert.ok(!releases[0]?.path.endsWith(published.id));
    while (server.services.uploads.active > 0) await new Promise((r) => setTimeout(r, 5));

    held.open(); // its chunk now finds no upload
    await assert.rejects(
      running,
      (err) => err instanceof ApiClientError && err.code === 'NOT_FOUND',
    );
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
    wire.chunkDelayMs = 30;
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

  describe('pausing when the network stays down (review H1)', { timeout: 10_000 }, () => {
    /** Chunk PUTs fail as if offline while `offline` is set; `stalls` records each pause. */
    const flaky = async () => {
      const { drop, wire } = await open();
      const state = { offline: true };
      wire.fault = (call) => (state.offline && chunkOf(call) !== undefined ? 'network' : undefined);
      const stalls: ApiClientError[] = [];
      let resume: () => void = () => undefined;
      let decline: (reason: unknown) => void = () => undefined;
      const onStall = (err: ApiClientError) => {
        stalls.push(err);
        return new Promise<void>((resolve, reject) => {
          resume = resolve;
          decline = reject;
        });
      };
      const paused = async (count = 1) => {
        for (let i = 0; stalls.length < count; i++) {
          if (i > 500) assert.fail('never paused');
          await new Promise((r) => setTimeout(r, 2));
        }
      };
      return {
        drop,
        wire,
        state,
        stalls,
        onStall,
        paused,
        resume: () => resume(),
        decline: (r: unknown) => decline(r),
      };
    };

    test('chunks failing together share one pause, and the same upload resumes', async () => {
      const t = await flaky();
      const size = 3 * CHUNK_SIZE + 1;
      const done = uploadFile(t.drop.session, file(size), options({ onStall: t.onStall }));
      await t.paused();
      await new Promise((r) => setTimeout(r, 50)); // every worker has given up by now
      assert.equal(t.stalls.length, 1);
      assert.equal(t.stalls[0]?.code, 'NETWORK');
      t.state.offline = false;
      t.resume();
      const info = await done;
      assert.equal(info.size, size);
      assert.equal(t.wire.count('POST', /^\/uploads$/), 1, 'the same upload, not a new one');
      assert.equal(t.wire.count('DELETE', /^\/uploads\//), 0);
      assert.deepEqual(
        (await t.drop.session.refresh()).files.map((f) => f.id),
        [info.id],
      );
      await settled(t.drop);
    });

    test('a pause can pause again, and a declined one gives up and releases', async () => {
      const t = await flaky();
      const failure = uploadFile(t.drop.session, file(10), options({ onStall: t.onStall }));
      await t.paused();
      t.resume(); // still offline
      await t.paused(2);
      const reason = new Error('the user gave up');
      t.decline(reason);
      await assert.rejects(failure, (err) => err === reason);
      assert.equal(t.wire.count('DELETE', /^\/uploads\/[\w-]{22}$/), 1);
      await settled(t.drop);
    });

    test('an abort while paused cancels and releases', async () => {
      const t = await flaky();
      const controller = new AbortController();
      const failure = uploadFile(
        t.drop.session,
        file(10),
        options({ onStall: t.onStall, signal: controller.signal }),
      );
      await t.paused();
      const reason = new Error('cancelled while paused');
      controller.abort(reason);
      await assert.rejects(failure, (err) => err === reason);
      assert.equal(t.wire.count('DELETE', /^\/uploads\//), 1);
      await settled(t.drop);
    });

    test('what a retry cannot fix fails at once, without a pause', async () => {
      const { drop, wire } = await open();
      wire.fault = (call) => (chunkOf(call) === 0 ? errorReply(403, 'KEY_INVALID') : undefined);
      let stalled = 0;
      const onStall = async () => {
        stalled++;
        throw new Error('declined'); // so a wrong pause fails here rather than looping
      };
      await assert.rejects(
        uploadFile(drop.session, file(10), options({ onStall })),
        (err) => err instanceof ApiClientError && err.code === 'KEY_INVALID',
      );
      assert.equal(stalled, 0);
      await settled(drop);
    });

    test('an upload the server forgot during the pause starts over', async () => {
      const t = await flaky();
      const done = uploadFile(
        t.drop.session,
        file(CHUNK_SIZE + 5),
        options({ onStall: t.onStall }),
      );
      await t.paused();
      // As the idle sweep or a restart would: the server drops the upload.
      const first = t.wire.calls.find((c) => chunkOf(c) !== undefined)?.path.split('/')[2];
      assert.ok(first);
      await t.drop.session.withTicket((ticket) => t.drop.api.cancelUpload(ticket, first));
      t.state.offline = false;
      t.resume();
      const info = await done;
      assert.equal(info.size, CHUNK_SIZE + 5);
      assert.equal(t.wire.count('POST', /^\/uploads$/), 2, 'started over once');
      assert.equal((await t.drop.session.refresh()).files.length, 1);
      await settled(t.drop);
    });

    test('without a pause, a NOT_FOUND is final', async () => {
      const { drop, wire } = await open();
      wire.fault = (call) => (chunkOf(call) === 0 ? errorReply(404, 'NOT_FOUND') : undefined);
      await assert.rejects(
        uploadFile(drop.session, file(10), options({ onStall: async () => undefined })),
        (err) => err instanceof ApiClientError && err.code === 'NOT_FOUND',
      );
      assert.equal(wire.count('POST', /^\/uploads$/), 1);
      await settled(drop);
    });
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
    wire.chunkDelayMs = 20;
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
    const renewal = gate();
    wire.onResponse = (call) => {
      if (call.method === 'POST' && call.path === '/uploads') clock.advance(60_000);
      if (call.method === 'POST' && call.path === '/session') setTimeout(renewal.open, 20);
    };
    // Chunk 2 leaves with the old ticket but only reaches the server once the renewal is done.
    wire.hold = (call) => (chunkOf(call) === 2 && call.attempt === 1 ? renewal.opened : undefined);
    const size = 2 * CHUNK_SIZE + 1;
    const info = await uploadFile(drop.session, file(size), options());
    assert.equal(info.size, size);
    assert.equal(wire.count('PUT', /\/chunks\/2$/), 2);
    assert.equal(wire.count('POST', /^\/session$/), 2);
    secrets.push(info.id, ...dropSecrets(drop));
  });

  /**
   * An open drop whose ticket has expired, and whose renewal's challenge is held at a gate.
   * `joined()` counts the callers that have asked for the renewal.
   */
  async function renewalHeld() {
    const wire = new Wire();
    const drop = await openDrop(server, { fetch: wire.fetch });
    secrets.push(...dropSecrets(drop));
    clock.advance(60_000);
    const pow = gate();
    wire.hold = (call) => (call.method === 'POST' && call.path === '/pow' ? pow.opened : undefined);
    let joined = 0;
    const renew = drop.session.renew.bind(drop.session);
    drop.session.renew = (signal) => {
      joined++;
      return renew(signal);
    };
    /** Calls one after the other, so their requests never race for connections. */
    const callers = async (...signals: (AbortSignal | undefined)[]) => {
      const calls: Promise<unknown>[] = [];
      for (const signal of signals) {
        const call = drop.session.refresh(signal);
        call.catch(() => undefined); // awaited by the test
        calls.push(call);
        while (joined < calls.length) await new Promise((resolve) => setTimeout(resolve, 2));
      }
      return calls;
    };
    return { wire, drop, pow, callers };
  }

  test("one caller's cancel leaves a shared renewal to the others", {
    timeout: 10_000,
  }, async () => {
    const { wire, drop, pow, callers } = await renewalHeld();
    const cancel = new AbortController();
    const reason = new Error('cancelled');
    const [first, second] = await callers(cancel.signal, undefined);
    cancel.abort(reason);
    await assert.rejects(first as Promise<unknown>, (err) => err === reason); // at once
    pow.open();
    await second;
    assert.equal(wire.count('POST', /^\/pow$/), 2, 'one renewal');
    assert.equal(wire.count('POST', /^\/session$/), 2);
    secrets.push(...dropSecrets(drop));
  });

  test('a renewal that nobody waits for any more is stopped', { timeout: 10_000 }, async () => {
    const { wire, drop, pow, callers } = await renewalHeld();
    const [a, b] = [new AbortController(), new AbortController()];
    const calls = await callers(a.signal, b.signal);
    a.abort();
    b.abort();
    for (const call of calls) {
      await assert.rejects(call, (err) => (err as Error).name === 'AbortError');
    }
    wire.hold = () => undefined;
    pow.open(); // its request was aborted meanwhile, so the renewal ends here
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(wire.count('POST', /^\/session$/), 1, 'no session opened for nobody');
    // The next caller starts a renewal of its own.
    await drop.session.refresh();
    assert.equal(wire.count('POST', /^\/session$/), 2);
    secrets.push(...dropSecrets(drop));
  });

  test('logs never contain tickets, IDs or keys', () => {
    assert.match(server.logText(), /upload\.completed/);
    assertLogsFree(server, secrets);
  });
});
