/**
 * What the server logs when a request goes wrong (review M7). A client's own doing, such as a chunk
 * cut short or a cancel racing a chunk, is no error. A real failure names its route and errno,
 * never an ID. Refusals by the rate limits come as one line per bucket and minute, with a count,
 * so nobody can flood the log with them.
 */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { access, unlink } from 'node:fs/promises';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { Readable } from 'node:stream';
import { after, before, describe, type TestContext, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { ROUTES } from '../../shared/contract.ts';
import { addKeyWithCli } from '../helpers/cli.ts';
import {
  assertLogsFree,
  begin,
  cancel,
  type Drop,
  dropSecrets,
  fakeChunk,
  openDrop,
  partFiles,
  publish,
  rejectsWith,
  sendChunks,
} from '../helpers/drops.ts';
import { plentyOfDisk, startTestServer, type TestServer } from '../helpers/server.ts';

/** One chunk. */
const SIZE = 3000;

const exists = (path: string) =>
  access(path).then(
    () => true,
    () => false,
  );

async function until(condition: () => boolean, what: string): Promise<void> {
  for (let waited = 0; !condition(); waited += 10) {
    if (waited > 5_000) assert.fail(`timed out waiting for ${what}`);
    await delay(10);
  }
}

const JSON_TYPE = { 'content-type': 'application/json' };

describe('failures in the log', () => {
  let server: TestServer;
  let key: string;
  let drop: Drop;
  const secrets: string[] = [];
  /** While set, the disk check of the next chunk waits for it (and calls `stalled`). */
  let hold: { readonly until: Promise<void>; readonly stalled: () => void } | undefined;

  before(async () => {
    server = await startTestServer({
      setup: async (dir) => {
        key = (await addKeyWithCli(dir, 'alice')).key;
      },
      // Every chunk checks the disk, so a test can hold a chunk there.
      diskRecheckBytes: 1,
      statDisk: async (path) => {
        const held = hold;
        if (held) {
          held.stalled();
          await held.until;
        }
        return plentyOfDisk(path);
      },
    });
    drop = await openDrop(server);
    secrets.push(key, ...dropSecrets(drop));
  });
  after(() => server.close());

  /** Starts an upload of one chunk; returns its ID and its part file. */
  const opened = async () => {
    const earlier = new Set(await partFiles(server.dataDir));
    const { uploadId } = await begin(drop, key, SIZE);
    secrets.push(uploadId);
    const part = (await partFiles(server.dataDir)).find((path) => !earlier.has(path));
    assert.ok(part);
    return { uploadId, part };
  };
  /** Cancels an upload a test left open, if it did. */
  const discard = (uploadId: string) => cancel(drop, uploadId).catch(() => undefined);

  /** The log lines written while `run` ran, and until it settled. */
  const linesDuring = async (run: () => Promise<void>) => {
    const from = server.logs.length;
    await run();
    return server.logs.slice(from);
  };

  test('a client that stops mid-chunk is no error: a debug line, and the chunk can come again', async (t) => {
    const { uploadId } = await opened();
    t.after(() => discard(uploadId));
    const lines = await linesDuring(async () => {
      const chunk = fakeChunk(SIZE, 0);
      const { hostname, port } = new URL(server.url);
      const arrived = once(server.server, 'request');
      const req = httpRequest({
        hostname,
        port,
        method: 'PUT',
        path: ROUTES.uploadChunk(uploadId, 0),
        headers: {
          authorization: `Bearer ${drop.session.ticket}`,
          'content-type': 'application/octet-stream',
          'content-length': String(chunk.length),
        },
      });
      req.on('error', () => undefined);
      req.write(chunk.subarray(0, 1000));
      await arrived;
      await delay(50); // the handler is reading the body
      req.destroy();
      await until(
        () => server.logs.some((line) => line.event === 'upload.chunk_cut'),
        'upload.chunk_cut',
      );
    });
    assert.deepEqual(
      lines.map(({ level, event }) => ({ level, event })),
      [{ level: 'debug', event: 'upload.chunk_cut' }],
    );
    await sendChunks(drop, uploadId, SIZE);
  });

  test('a cancel that overtakes a chunk answers NOT_FOUND and logs no error', async (t) => {
    const { uploadId, part } = await opened();
    let release!: () => void;
    let stalled!: () => void;
    const isStalled = new Promise<void>((resolve) => {
      stalled = resolve;
    });
    hold = { until: new Promise((resolve) => (release = resolve)), stalled };
    // Whatever happens, the held chunk goes on: the server can't close while it waits.
    t.after(() => {
      hold = undefined;
      release();
    });
    const lines = await linesDuring(async () => {
      const sending = drop.session.withTicket((ticket) =>
        drop.api.putChunk(ticket, uploadId, 0, fakeChunk(SIZE, 0)),
      );
      sending.catch(() => undefined); // awaited below
      await isStalled;
      hold = undefined;
      // The cancel removes the part file before the chunk gets to open it.
      await cancel(drop, uploadId);
      assert.equal(await exists(part), false);
      release();
      await rejectsWith(sending, 'NOT_FOUND');
    });
    assert.deepEqual(
      lines.map(({ level, event }) => ({ level, event })),
      [{ level: 'info', event: 'upload.aborted' }],
    );
  });

  test('a real failure is an error that names its route and errno, never an ID', async (t) => {
    const { uploadId, part } = await opened();
    t.after(() => discard(uploadId));
    await unlink(part); // gone, though the upload is still open
    const lines = await linesDuring(async () => {
      await rejectsWith(
        drop.session.withTicket((ticket) =>
          drop.api.putChunk(ticket, uploadId, 0, fakeChunk(SIZE, 0)),
        ),
        'INTERNAL',
      );
    });
    assert.deepEqual(lines, [
      {
        t: lines[0]?.t,
        level: 'error',
        event: 'http.unhandled',
        route: `PUT ${ROUTES.uploadChunk(':uploadId', ':index')}`,
        error: 'ENOENT',
      },
    ]);
  });

  describe('a download that ends early', () => {
    /** Serves chunk 0 of a published file from `stream`, which claims to be 1000 bytes long. */
    const download = async (t: TestContext, stream: Readable) => {
      const file = await publish(drop, key, SIZE);
      secrets.push(file.id);
      t.mock.method(server.services.files, 'openChunk', async () => ({ stream, length: 1000 }));
      const ticket = await drop.session.withTicket(async (ticket) => ticket);
      const req = httpRequest(`${server.url}${ROUTES.fileChunk(file.id, 0)}`, {
        headers: { authorization: `Bearer ${ticket}` },
      });
      req.on('error', () => undefined); // a cut response is the point
      req.end();
      const [res] = (await once(req, 'response')) as [IncomingMessage];
      res.on('error', () => undefined);
      await once(res, 'data');
      return req;
    };
    const event = (name: string) => () => server.logs.some((line) => line.event === name);

    test('when the client leaves, is a debug line', async (t) => {
      const endless = new Readable({ read() {} });
      endless.push(Buffer.alloc(100));
      const req = await download(t, endless);
      const from = server.logs.length;
      req.destroy();
      await until(event('chunk.download_cut'), 'the debug line');
      const lines = server.logs.slice(from);
      assert.deepEqual(lines, [
        { t: lines[0]?.t, level: 'debug', event: 'chunk.download_cut', error: lines[0]?.error },
      ]);
      assert.match(String(lines[0]?.error), /^(ERR_STREAM_PREMATURE_CLOSE|ECONNRESET|EPIPE)$/);
    });

    test('when the read fails, is an error naming the errno', async (t) => {
      const failing = new Readable({ read() {} });
      failing.push(Buffer.alloc(100));
      const req = await download(t, failing);
      const from = server.logs.length;
      failing.destroy(Object.assign(new Error('read failed'), { code: 'EIO' }));
      await until(event('chunk.read_failed'), 'the error line');
      req.destroy();
      const lines = server.logs.slice(from);
      assert.deepEqual(lines, [
        { t: lines[0]?.t, level: 'error', event: 'chunk.read_failed', error: 'EIO' },
      ]);
    });
  });

  test('logs never contain tickets, IDs, keys or the client address', () => {
    assertLogsFree(server, secrets);
  });
});

describe('other refusals', () => {
  let server: TestServer;
  let key: string;

  before(async () => {
    server = await startTestServer({
      env: { DD_MAX_TOTAL_FILES: '1', DD_MAX_DROP_FILES: '1' },
      setup: async (dir) => {
        key = (await addKeyWithCli(dir, 'alice')).key;
      },
    });
  });
  after(() => server.close());

  test('are counted by code and logged once a flush; a full server is a warning', async () => {
    const [first, drop] = [await openDrop(server), await openDrop(server)];
    await begin(first, key, 1);
    await rejectsWith(begin(drop, key, 1), 'QUOTA_GLOBAL');
    await rejectsWith(begin(drop, `ddk_${'A'.repeat(43)}`, 1), 'KEY_INVALID');
    await rejectsWith(begin(drop, key, 1), 'QUOTA_GLOBAL');
    assert.ok(!server.logText().includes('request.refused'), 'nothing until the flush');

    server.services.refusalLog.flush();
    const logged = server.logs.filter((line) => line.event === 'request.refused');
    assert.deepEqual(
      logged.map(({ level, code, count }) => ({ level, code, count })),
      [
        { level: 'warn', code: 'QUOTA_GLOBAL', count: 2 },
        { level: 'info', code: 'KEY_INVALID', count: 1 },
      ],
    );
    assertLogsFree(server, [key, ...dropSecrets(first), ...dropSecrets(drop)]);
  });
});

describe('refusals by the rate limits', () => {
  let server: TestServer;

  before(async () => {
    // 1 session an hour: 4 proof-of-work challenges.
    server = await startTestServer({ env: { DD_SESSIONS_PER_IP_HOUR: '1' } });
  });
  after(() => server.close());

  const ask = async (route: string): Promise<number> =>
    (await fetch(`${server.url}${route}`, { method: 'POST', headers: JSON_TYPE })).status;

  test('are counted per bucket and logged once a flush, not once a refusal', async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 30; i++) statuses.push(await ask(ROUTES.pow));
    // An empty body: the session bucket is charged before the body is read (not the type).
    for (let i = 0; i < 3; i++) statuses.push(await ask(ROUTES.session));
    const refused = (from: number, to: number) =>
      statuses.slice(from, to).filter((status) => status === 429).length;
    assert.equal(refused(0, 30), 26);
    assert.equal(refused(30, 33), 2);
    assert.ok(!server.logText().includes('rate.limited'), 'nothing until the flush');

    server.services.rateLog.flush();
    const logged = server.logs.filter((line) => line.event === 'rate.limited');
    assert.deepEqual(
      logged.map(({ level, bucket, count }) => ({ level, bucket, count })),
      [
        { level: 'info', bucket: 'pow', count: 26 },
        { level: 'info', bucket: 'session', count: 2 },
      ],
    );
    // The next flush starts from zero, and has nothing to say.
    server.services.rateLog.flush();
    assert.equal(server.logs.filter((line) => line.event === 'rate.limited').length, 2);
    // Not counted twice: request.refused leaves RATE_LIMITED to rate.limited. (The one session
    // request that got past the limit had no body: BAD_REQUEST.)
    server.services.refusalLog.flush();
    const others = server.logs.filter((line) => line.event === 'request.refused');
    assert.deepEqual(
      others.map(({ code, count }) => ({ code, count })),
      [{ code: 'BAD_REQUEST', count: 1 }],
    );
  });
});
