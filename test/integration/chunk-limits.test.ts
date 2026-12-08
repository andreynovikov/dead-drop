/**
 * Chunk transfers are capped per ticket (REVIEW.md L3): someone with a password can't hold
 * connections and file handles open without bound by reading or writing slowly. The page runs
 * fewer at once than the cap, across all its uploads and downloads, so it never meets it.
 */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { type ClientRequest, request as httpRequest } from 'node:http';
import { after, before, describe, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  CHUNK_REQUESTS_AT_ONCE,
  CHUNK_REQUESTS_PER_TICKET,
  CHUNK_SIZE,
  ROUTES,
} from '../../shared/contract.ts';
import { cipherChunkSize } from '../../shared/layout.ts';
import type { Fetch } from '../../web/src/core/api.ts';
import { BlobSink, downloadFile } from '../../web/src/core/download.ts';
import { uploadFile } from '../../web/src/core/upload.ts';
import { addKeyWithCli } from '../helpers/cli.ts';
import { assertLogsFree, begin, type Drop, dropSecrets, openDrop } from '../helpers/drops.ts';
import { newFileId } from '../helpers/fixtures.ts';
import { rawRequest, startTestServer, type TestServer } from '../helpers/server.ts';

describe('chunk requests per ticket', () => {
  let server: TestServer;
  let key = '';
  const secrets: string[] = [];

  before(async () => {
    server = await startTestServer({
      setup: async (dir) => {
        key = (await addKeyWithCli(dir, 'alice')).key;
      },
    });
  });
  after(() => server.close());

  test('the page runs fewer than the server allows', () => {
    assert.ok(CHUNK_REQUESTS_AT_ONCE < CHUNK_REQUESTS_PER_TICKET);
  });

  test('a ticket gets at most CHUNK_REQUESTS_PER_TICKET at once; another ticket is unaffected', async () => {
    const drop = await openDrop(server);
    const other = await openDrop(server);
    secrets.push(...dropSecrets(drop), ...dropSecrets(other));
    const size = (CHUNK_REQUESTS_PER_TICKET + 1) * CHUNK_SIZE;
    const { uploadId, fileId } = await begin(drop, key, size);
    secrets.push(uploadId, fileId);
    const auth = (d: Drop) => ({ authorization: `Bearer ${d.session.ticket}` });
    // A chunk GET of a file that doesn't exist: 404, unless the ticket is at its cap.
    const probe = (d: Drop) =>
      rawRequest(server.url, 'GET', ROUTES.fileChunk(newFileId(), 0), auth(d));

    // Chunk PUTs that send one byte and then nothing: their handlers wait for the rest.
    const stalled: ClientRequest[] = [];
    for (let index = 0; index < CHUNK_REQUESTS_PER_TICKET; index++) {
      const req = httpRequest(new URL(ROUTES.uploadChunk(uploadId, index), server.url), {
        method: 'PUT',
        headers: {
          ...auth(drop),
          'content-type': 'application/octet-stream',
          'content-length': cipherChunkSize(size, index),
        },
      });
      req.on('error', () => undefined);
      req.write(new Uint8Array(1));
      stalled.push(req);
    }
    try {
      const until = async (status: number) => {
        for (let i = 0; (await probe(drop)).status !== status; i++) {
          assert.ok(i < 200, `never ${status}`);
          await sleep(10);
        }
      };
      await until(429);
      const refused = await probe(drop);
      assert.match(refused.body, /"code":"RATE_LIMITED"/);
      assert.equal(refused.headers['retry-after'], '1');
      const put = await rawRequest(
        server.url,
        'PUT',
        ROUTES.uploadChunk(uploadId, CHUNK_REQUESTS_PER_TICKET),
        { ...auth(drop), 'content-type': 'application/octet-stream', 'content-length': '1' },
        'x',
      );
      assert.equal(put.status, 429, 'uploads and downloads share the count');
      assert.equal((await probe(other)).status, 404, 'another session has its own');

      stalled.pop()?.destroy();
      await until(404); // one slot is free again
    } finally {
      for (const req of stalled) req.destroy();
    }
  });

  test('a page with many transfers at once keeps to CHUNK_REQUESTS_AT_ONCE', async () => {
    let inFlight = 0;
    let peak = 0;
    // Counts chunk requests until their bodies are read, and slows them so they overlap.
    const counting: Fetch = async (input, init) => {
      if (!/\/chunks\/\d+$/.test(new URL(input).pathname)) return fetch(input, init);
      peak = Math.max(peak, ++inFlight);
      try {
        await sleep(20);
        const res = await fetch(input, init);
        const body = await res.arrayBuffer();
        return new Response(res.status === 204 ? null : body, res);
      } finally {
        inFlight--;
      }
    };
    const drop = await openDrop(server, { fetch: counting });
    secrets.push(...dropSecrets(drop));
    // Three chunks each: three uploads want 9 requests at once, four downloads 12.
    const sources = [0, 1, 2].map(
      (i) => new File([randomBytes(2 * CHUNK_SIZE + 1)], `f${i}.bin`, { lastModified: 0 }),
    );
    const uploaded = await Promise.all(
      sources.map((file) => uploadFile(drop.session, file, { key, ttlSeconds: 3600, burn: false })),
    );
    assert.equal(peak, CHUNK_REQUESTS_AT_ONCE, 'uploads');
    peak = 0;
    const files = [...uploaded, uploaded[0]].filter((f) => f !== undefined);
    await Promise.all(
      files.map((file) => downloadFile(drop.session, file, (meta) => new BlobSink(meta.type))),
    );
    assert.equal(peak, CHUNK_REQUESTS_AT_ONCE, 'downloads');
    secrets.push(...uploaded.map((f) => f.id));
  });

  test('logs never contain IDs, tickets or the key', () => {
    assertLogsFree(server, [key, ...secrets]);
  });
});
