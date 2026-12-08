/**
 * What the server logs when a request goes wrong (review M7). A client's own doing, such as a chunk
 * cut short or a cancel racing a chunk, is no error. A real failure names its route and errno,
 * never an ID. Refusals by the rate limits come as one line per bucket and minute, with a count,
 * so nobody can flood the log with them.
 */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { access, unlink } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { after, before, describe, test } from 'node:test';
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

  test('logs never contain tickets, IDs, keys or the client address', () => {
    assertLogsFree(server, secrets);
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
  });
});
