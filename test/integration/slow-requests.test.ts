/**
 * Requests are limited by inactivity, never by total time (REVIEW.md M4): a chunk on a slow but
 * steady link arrives however long it takes, and one that stops moving is cut. The tests shrink
 * the idle limit to 300 ms; production uses IDLE_TIMEOUT_MS.
 */
import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import { after, before, describe, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { IDLE_TIMEOUT_MS } from '../../server/http/server.ts';
import { ROUTES } from '../../shared/contract.ts';
import { cipherChunkSize } from '../../shared/layout.ts';
import { addKeyWithCli } from '../helpers/cli.ts';
import {
  assertLogsFree,
  begin,
  complete,
  type Drop,
  dropSecrets,
  openDrop,
} from '../helpers/drops.ts';
import { startTestServer, type TestServer } from '../helpers/server.ts';

const IDLE_MS = 300;
const SIZE = 64 * 1024;

describe('slow requests', () => {
  let server: TestServer;
  let key = '';
  let drop: Drop;
  const ids: string[] = [];

  before(async () => {
    server = await startTestServer({
      idleTimeoutMs: IDLE_MS,
      setup: async (dir) => {
        key = (await addKeyWithCli(dir, 'alice')).key;
      },
    });
    drop = await openDrop(server);
  });
  after(() => server.close());

  /**
   * PUTs chunk 0 in `pieces` parts, `pauseMs` apart, stopping before the last part if `stall`.
   * Settles with the status, or with the error that ended the connection.
   */
  const sendSlowly = (
    uploadId: string,
    pieces: number,
    pauseMs: number,
    stall = false,
  ): Promise<number | Error> => {
    const body = new Uint8Array(cipherChunkSize(SIZE, 0));
    const url = new URL(ROUTES.uploadChunk(uploadId, 0).slice(1), server.appUrl);
    return new Promise((resolve) => {
      const req = httpRequest(
        url,
        {
          method: 'PUT',
          headers: {
            authorization: `Bearer ${drop.session.ticket}`,
            'content-type': 'application/octet-stream',
            'content-length': body.length,
          },
        },
        (res) => {
          res.resume();
          res.on('end', () => resolve(res.statusCode ?? 0));
        },
      );
      req.on('error', resolve);
      void (async () => {
        const step = Math.ceil(body.length / pieces);
        for (let i = 0; i < pieces; i++) {
          if (stall && i === pieces - 1) return; // never sends the rest
          req.write(body.subarray(i * step, (i + 1) * step));
          await sleep(pauseMs);
        }
        req.end();
      })();
    });
  };

  test('the server limits inactivity, not total time', () => {
    assert.equal(server.server.requestTimeout, 0);
    assert.equal(server.server.timeout, IDLE_MS);
    assert.equal(IDLE_TIMEOUT_MS, 120_000);
  });

  test('a chunk that keeps moving arrives, though it takes four idle limits in all', async () => {
    const { uploadId, fileId } = await begin(drop, key, SIZE);
    ids.push(uploadId, fileId);
    const started = Date.now();
    // 15 parts, 100 ms apart: the last arrives after 1.4 s, and the reply comes with it.
    assert.equal(await sendSlowly(uploadId, 15, IDLE_MS / 3), 204);
    assert.ok(Date.now() - started > 4 * IDLE_MS, 'it really was slow');
    await complete(drop, key, uploadId);
  });

  test('a chunk that stops moving is cut once it was idle for the limit', {
    timeout: 5000,
  }, async () => {
    const { uploadId, fileId } = await begin(drop, key, SIZE);
    ids.push(uploadId, fileId);
    const started = Date.now();
    const result = await sendSlowly(uploadId, 4, 10, true);
    assert.ok(result instanceof Error, `cut, not answered (${String(result)})`);
    assert.ok(Date.now() - started < 10 * IDLE_MS, 'cut soon after the limit');
    // The upload itself goes on: the chunk can come again.
    assert.equal(await sendSlowly(uploadId, 1, 0), 204);
    await complete(drop, key, uploadId);
  });

  test('logs never contain the IDs', () => {
    assertLogsFree(server, [key, ...ids, ...dropSecrets(drop)]);
  });
});
