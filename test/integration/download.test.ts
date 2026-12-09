/**
 * Downloading end to end with the browser's own code (web/src/core/download.ts): byte-exact
 * round trips, the chunk endpoint's edges, burn and keep, deletion, expiry, tampering on disk,
 * a bad network, and "download all".
 */
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { access, readFile, writeFile } from 'node:fs/promises';
import { after, before, describe, test } from 'node:test';
import { chargedBytes } from '../../server/domain/records.ts';
import { CHUNK_SIZE, type FileInfo, ROUTES } from '../../shared/contract.ts';
import { cipherChunkOffset, cipherChunkSize } from '../../shared/layout.ts';
import { ApiClientError } from '../../web/src/core/api.ts';
import { CryptoError } from '../../web/src/core/crypto.ts';
import {
  BlobSink,
  type DownloadOptions,
  type DownloadProgress,
  type DownloadSink,
  downloadAll,
  downloadFile,
  StreamSink,
} from '../../web/src/core/download.ts';
import { uploadFile } from '../../web/src/core/upload.ts';
import { addKeyWithCli, runKeys } from '../helpers/cli.ts';
import { TestClock } from '../helpers/clock.ts';
import { assertLogsFree, type Drop, dropSecrets, openDrop, rejectsWith } from '../helpers/drops.ts';
import { startTestServer, type TestServer } from '../helpers/server.ts';
import { chunkOf, gate, rateLimited, Wire } from '../helpers/wire.ts';

const MiB = 1024 * 1024;

interface Uploaded {
  readonly info: FileInfo;
  readonly bytes: Buffer;
  readonly name: string;
}

async function upload(
  drop: Drop,
  key: string,
  size: number,
  options: { burn?: boolean; ttlSeconds?: number; name?: string; type?: string } = {},
): Promise<Uploaded> {
  const bytes = randomBytes(size);
  const name = options.name ?? `file-${size}.bin`;
  const source = new File([bytes], name, { type: options.type ?? '', lastModified: 0 });
  const info = await uploadFile(drop.session, source, {
    key,
    ttlSeconds: options.ttlSeconds ?? 3600,
    burn: options.burn ?? false,
  });
  return { info, bytes, name };
}

/** Downloads into memory; returns the bytes, the result and whether the sink was aborted. */
async function download(drop: Drop, info: FileInfo, options: DownloadOptions = {}) {
  let sink: BlobSink | undefined;
  const result = await downloadFile(
    drop.session,
    info,
    (meta) => {
      sink = new BlobSink(meta.type);
      return sink;
    },
    options,
  );
  const blob = (sink as BlobSink | undefined)?.blob();
  assert.ok(blob);
  return { bytes: Buffer.from(await blob.arrayBuffer()), blob, result };
}

/** A sink that records what happened to it. */
class RecordingSink implements DownloadSink {
  readonly chunks: Uint8Array[] = [];
  closed = false;
  aborted: unknown;
  async write(plaintext: Uint8Array): Promise<void> {
    this.chunks.push(plaintext);
  }
  async close(): Promise<void> {
    this.closed = true;
  }
  async abort(reason: unknown): Promise<void> {
    this.aborted = reason ?? 'aborted';
  }
}

async function exists(path: string): Promise<boolean> {
  return access(path).then(
    () => true,
    () => false,
  );
}

const sha256 = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');

describe('downloads', () => {
  let server: TestServer;
  let key: string;
  let drop: Drop;
  const secrets: string[] = [];

  before(async () => {
    server = await startTestServer({
      setup: async (dir) => {
        key = (await addKeyWithCli(dir, 'alice')).key;
        await addKeyWithCli(dir, 'revoked');
      },
    });
    drop = await openDrop(server);
    secrets.push(key);
  });
  after(() => server.close());

  describe('byte-exact round trips', () => {
    for (const size of [0, 1, 4 * MiB, 4 * MiB + 1, 9 * MiB]) {
      test(`${size} B`, async () => {
        const sent = await upload(drop, key, size, { name: `rt-${size}.dat`, type: 'x/y' });
        secrets.push(sent.info.id);
        const progress: DownloadProgress[] = [];
        const got = await download(drop, sent.info, { onProgress: (p) => progress.push(p) });
        assert.equal(got.bytes.length, size);
        assert.equal(sha256(got.bytes), sha256(sent.bytes));
        assert.equal(got.blob.type, 'x/y');
        assert.deepEqual(got.result, {
          meta: { v: 1, name: `rt-${size}.dat`, type: 'x/y', size, lastModified: 0 },
          claimed: false,
        });
        assert.deepEqual(progress.at(-1), { receivedBytes: size, totalBytes: size });
      });
    }

    test('into a stream, in order, with backpressure respected', async () => {
      const sent = await upload(drop, key, 9 * MiB);
      secrets.push(sent.info.id);
      const received: Uint8Array[] = [];
      const stream = new WritableStream<Uint8Array>(
        {
          async write(chunk) {
            await new Promise((resolve) => setTimeout(resolve, 5));
            received.push(chunk);
          },
        },
        new CountQueuingStrategy({ highWaterMark: 1 }),
      );
      await downloadFile(drop.session, sent.info, () => new StreamSink(stream));
      assert.equal(sha256(Buffer.concat(received)), sha256(sent.bytes));
      assert.deepEqual(
        received.map((c) => c.length),
        [4 * MiB, 4 * MiB, MiB],
      );
    });
  });

  describe('the chunk endpoint', () => {
    let file: Uploaded;
    before(async () => {
      file = await upload(drop, key, 4 * MiB + 10);
      secrets.push(file.info.id);
    });
    const get = (path: string, ticket = drop.session.ticket) =>
      fetch(`${server.url}${path}`, { headers: { authorization: `Bearer ${ticket}` } });

    test('serves exactly the chunk, never cached', async () => {
      for (const index of [0, 1]) {
        const res = await get(ROUTES.fileChunk(file.info.id, index));
        assert.equal(res.status, 200);
        assert.equal(res.headers.get('content-type'), 'application/octet-stream');
        assert.equal(res.headers.get('cache-control'), 'no-store');
        const expected = cipherChunkSize(file.info.size, index);
        assert.equal(res.headers.get('content-length'), String(expected));
        const body = Buffer.from(await res.arrayBuffer());
        const onDisk = await readFile(server.services.store.paths(drop.dropKey, file.info.id).bin);
        const at = cipherChunkOffset(file.info.size, index);
        assert.deepEqual(body, onDisk.subarray(at, at + expected));
      }
    });

    test('rejects bad indexes, unknown files and other drops', async () => {
      const codeOf = async (res: Response) =>
        ((await res.json()) as { error: { code: string } }).error.code;
      for (const index of ['2', '-1', 'x', '01x', '1e0']) {
        const res = await get(ROUTES.fileChunk(file.info.id, index));
        assert.equal(res.status, 400, index);
        assert.equal(await codeOf(res), 'BAD_CHUNK');
      }
      for (const id of ['A'.repeat(22), 'not-an-id', `${file.info.id}x`]) {
        const res = await get(ROUTES.fileChunk(id, 0));
        assert.equal(res.status, 404, id);
        assert.equal(await codeOf(res), 'NOT_FOUND');
      }
      const other = await openDrop(server);
      secrets.push(...dropSecrets(other));
      for (const path of [ROUTES.fileChunk(file.info.id, 0), ROUTES.fileClaim(file.info.id)]) {
        const res =
          path === ROUTES.fileChunk(file.info.id, 0)
            ? await get(path, other.session.ticket)
            : await fetch(`${server.url}${path}`, {
                method: 'POST',
                headers: { authorization: `Bearer ${other.session.ticket}` },
              });
        assert.equal(res.status, 404);
        assert.equal(await codeOf(res), 'NOT_FOUND');
      }
      const anonymous = await fetch(`${server.url}${ROUTES.fileChunk(file.info.id, 0)}`);
      assert.equal(anonymous.status, 401);
    });
  });

  describe('keep mode', () => {
    test('survives repeated downloads; nothing is claimed', async () => {
      const wire = new Wire();
      const reader = await openDrop(server, { password: drop.password, fetch: wire.fetch });
      const sent = await upload(drop, key, 1000, { burn: false });
      secrets.push(sent.info.id, ...dropSecrets(reader));
      for (let i = 0; i < 3; i++) {
        const got = await download(reader, sent.info);
        assert.equal(got.result.claimed, false);
        assert.deepEqual(got.bytes, sent.bytes);
      }
      assert.equal(wire.count('POST', /\/claim$/), 0);
      const claim = await reader.session.withTicket((t) => reader.api.claim(t, sent.info.id));
      assert.deepEqual(claim, { deleted: false, deleteAt: null });
      const listed = (await reader.session.refresh()).files.find((f) => f.id === sent.info.id);
      assert.equal(listed?.claimed, false);
    });
  });

  describe('integrity', () => {
    test('a flipped bit on disk fails the download: sink aborted, no claim', async () => {
      const sent = await upload(drop, key, 4 * MiB + 1, { burn: true });
      secrets.push(sent.info.id);
      const bin = server.services.store.paths(drop.dropKey, sent.info.id).bin;
      const stored = await readFile(bin);
      const at = cipherChunkOffset(sent.info.size, 1) + 3;
      stored.writeUInt8((stored.readUInt8(at) ^ 0x01) & 0xff, at);
      await writeFile(bin, stored);

      const wire = new Wire();
      const reader = await openDrop(server, { password: drop.password, fetch: wire.fetch });
      secrets.push(...dropSecrets(reader));
      const sink = new RecordingSink();
      await assert.rejects(
        downloadFile(reader.session, sent.info, () => sink),
        (err) => err instanceof CryptoError && err.code === 'DECRYPT_FAILED',
      );
      assert.equal(sink.closed, false);
      assert.ok(sink.aborted instanceof CryptoError);
      assert.equal(wire.count('POST', /\/claim$/), 0);
      const listed = (await reader.session.refresh()).files.find((f) => f.id === sent.info.id);
      assert.equal(listed?.claimed, false, 'the burn file is still there');
    });

    test('chunks swapped on disk fail at the first chunk', async () => {
      const sent = await upload(drop, key, 8 * MiB);
      secrets.push(sent.info.id);
      const bin = server.services.store.paths(drop.dropKey, sent.info.id).bin;
      const stored = await readFile(bin);
      const half = cipherChunkSize(sent.info.size, 0);
      await writeFile(bin, Buffer.concat([stored.subarray(half), stored.subarray(0, half)]));
      const sink = new RecordingSink();
      await assert.rejects(
        downloadFile(drop.session, sent.info, () => sink),
        (err) => err instanceof CryptoError && err.code === 'DECRYPT_FAILED',
      );
      assert.equal(sink.chunks.length, 0, 'nothing unverified reaches the sink');
    });

    test('a listed size that disagrees with the encrypted metadata fetches nothing', async () => {
      const sent = await upload(drop, key, 100);
      secrets.push(sent.info.id);
      const wire = new Wire();
      const reader = await openDrop(server, { password: drop.password, fetch: wire.fetch });
      secrets.push(...dropSecrets(reader));
      wire.calls.length = 0;
      for (const size of [99, 101, 4 * MiB + 100]) {
        await assert.rejects(
          downloadFile(reader.session, { ...sent.info, size }, () => new RecordingSink()),
          (err) => err instanceof CryptoError && err.code === 'BAD_META',
        );
      }
      assert.deepEqual(wire.calls, []);
    });
  });

  describe('a bad network', () => {
    test('chunk fetches are retried; a lost reply is fetched again', async () => {
      const sent = await upload(drop, key, 2 * CHUNK_SIZE + 5);
      secrets.push(sent.info.id);
      const wire = new Wire();
      const reader = await openDrop(server, { password: drop.password, fetch: wire.fetch });
      secrets.push(...dropSecrets(reader));
      wire.fault = (call) => {
        const index = chunkOf(call, 'GET');
        if (index === 0 && call.attempt === 1) return 'network';
        if (index === 1 && call.attempt <= 2) return 'lost';
        if (index === 2 && call.attempt === 1) return new Response('busy', { status: 503 });
        return undefined;
      };
      const got = await download(reader, sent.info, { retryDelayMs: () => 1 });
      assert.deepEqual(got.bytes, sent.bytes);
      assert.equal(wire.count('GET', /\/chunks\/0$/), 2);
      assert.equal(wire.count('GET', /\/chunks\/1$/), 3);
      assert.equal(wire.count('GET', /\/chunks\/2$/), 2);
    });

    test('a short rate limit on a chunk, the claim or the list is waited out (review L13)', async () => {
      const sent = await upload(drop, key, CHUNK_SIZE + 5, { burn: true });
      secrets.push(sent.info.id);
      const wire = new Wire();
      const reader = await openDrop(server, { password: drop.password, fetch: wire.fetch });
      secrets.push(...dropSecrets(reader));
      const refuse = new Set(['chunk 1', 'claim', 'list']);
      wire.fault = (call) => {
        const what =
          chunkOf(call, 'GET') === 1
            ? 'chunk 1'
            : call.path.endsWith('/claim')
              ? 'claim'
              : call.method === 'GET' && call.path === '/files'
                ? 'list'
                : undefined;
        return what && refuse.delete(what) ? rateLimited(1) : undefined;
      };
      const waited: number[] = [];
      const rateLimitDelayMs = (seconds: number) => {
        waited.push(seconds);
        return 1;
      };
      const got = await download(reader, sent.info, { rateLimitDelayMs });
      assert.deepEqual(got.bytes, sent.bytes);
      assert.equal(got.result.claimed, true);
      assert.deepEqual(waited, [1, 1]);
      assert.equal(wire.count('GET', /\/chunks\/1$/), 2);
      assert.equal(wire.count('POST', /\/claim$/), 2);

      // The list refresh has no retries, but waits out the second it is asked to (for real).
      const listed = await reader.session.refresh();
      assert.equal(refuse.size, 0);
      assert.equal(wire.count('GET', /^\/files$/), 2);
      assert.ok(!listed.files.some((f) => f.id === sent.info.id && !f.claimed));
    });

    test('reads at most two chunks ahead', async () => {
      const sent = await upload(drop, key, 6 * CHUNK_SIZE);
      secrets.push(sent.info.id);
      const wire = new Wire();
      wire.chunkDelayMs = 30;
      const reader = await openDrop(server, { password: drop.password, fetch: wire.fetch });
      secrets.push(...dropSecrets(reader));
      await download(reader, sent.info);
      assert.equal(wire.maxInFlightChunks, 3);
    });

    test('cancelling stops fetching and aborts the sink', async () => {
      const sent = await upload(drop, key, 3 * CHUNK_SIZE);
      secrets.push(sent.info.id);
      const wire = new Wire();
      const reader = await openDrop(server, { password: drop.password, fetch: wire.fetch });
      secrets.push(...dropSecrets(reader));
      const controller = new AbortController();
      const reason = new Error('user cancelled');
      const sink = new RecordingSink();
      await assert.rejects(
        downloadFile(reader.session, sent.info, () => sink, {
          signal: controller.signal,
          readAhead: 0,
          onProgress: ({ receivedBytes }) => {
            if (receivedBytes > 0) controller.abort(reason);
          },
        }),
        (err) => err === reason,
      );
      assert.equal(sink.aborted, reason);
      assert.equal(
        wire.count('GET', /\/chunks\//),
        1,
        'chunk 0 only: once cancelled, nothing more is asked for',
      );
    });

    // A browser that stops reading (download paused, a prompt open) leaves a sink's wait
    // pending; Cancel and Lock must still end the download at once.
    for (const stuck of ['write', 'close'] as const) {
      test(`cancelling doesn't wait for a sink whose ${stuck}() never returns`, {
        timeout: 10_000,
      }, async () => {
        const sent = await upload(drop, key, 10);
        secrets.push(sent.info.id);
        let waiting!: () => void;
        const isWaiting = new Promise<void>((resolve) => {
          waiting = resolve;
        });
        const sink = new RecordingSink();
        sink[stuck] = () => {
          waiting();
          return new Promise<void>(() => undefined);
        };
        const controller = new AbortController();
        const reason = new Error('locked');
        const downloading = downloadFile(drop.session, sent.info, () => sink, {
          signal: controller.signal,
        });
        await isWaiting;
        controller.abort(reason);
        await assert.rejects(downloading, (err) => err === reason);
        assert.equal(sink.aborted, reason);
        assert.equal(sink.closed, false);
      });
    }
  });

  describe('deleting', () => {
    test('needs an upload key: KEY_REQUIRED without, KEY_INVALID with a bad one', async () => {
      const sent = await upload(drop, key, 10);
      secrets.push(sent.info.id);
      for (const path of [ROUTES.file(sent.info.id), ROUTES.files]) {
        const res = await fetch(`${server.url}${path}`, {
          method: 'DELETE',
          headers: { authorization: `Bearer ${drop.session.ticket}` },
        });
        assert.equal(res.status, 401);
        assert.match(await res.text(), /KEY_REQUIRED/);
      }
      await rejectsWith(
        drop.session.deleteFile(`ddk_${'B'.repeat(43)}`, sent.info.id),
        'KEY_INVALID',
      );
      await rejectsWith(drop.session.deleteAll(`ddk_${'B'.repeat(43)}`), 'KEY_INVALID');
      assert.ok((await drop.session.refresh()).files.some((f) => f.id === sent.info.id));
    });

    test('a file: gone from the list, the disk and the quotas', async () => {
      const sent = await upload(drop, key, 1234);
      secrets.push(sent.info.id);
      const before = server.services.store.totals();
      await drop.session.refresh();
      assert.ok(drop.session.files.some((f) => f.id === sent.info.id));
      await drop.session.deleteFile(key, sent.info.id);
      assert.ok(!drop.session.files.some((f) => f.id === sent.info.id));
      assert.ok(!(await drop.session.refresh()).files.some((f) => f.id === sent.info.id));
      const paths = server.services.store.paths(drop.dropKey, sent.info.id);
      assert.equal(await exists(paths.bin), false);
      assert.equal(await exists(paths.record), false);
      assert.equal(server.services.store.totals().bytes, before.bytes - chargedBytes(1234));
      await rejectsWith(drop.session.deleteFile(key, sent.info.id), 'NOT_FOUND');
      await rejectsWith(
        drop.session.withTicket((t) => drop.api.getChunk(t, sent.info.id, 0)),
        'NOT_FOUND',
      );
    });

    test("another drop's file can't be deleted", async () => {
      const sent = await upload(drop, key, 10);
      const other = await openDrop(server);
      secrets.push(sent.info.id, ...dropSecrets(other));
      await rejectsWith(other.session.deleteFile(key, sent.info.id), 'NOT_FOUND');
      assert.equal(await other.session.deleteAll(key), 0);
      assert.ok((await drop.session.refresh()).files.some((f) => f.id === sent.info.id));
    });

    test('a file deleted during a download stops it', async () => {
      const sent = await upload(drop, key, 2 * CHUNK_SIZE);
      secrets.push(sent.info.id);
      const wire = new Wire();
      const reader = await openDrop(server, { password: drop.password, fetch: wire.fetch });
      secrets.push(...dropSecrets(reader));
      const deleted = gate();
      wire.hold = (call) => (chunkOf(call, 'GET') === 1 ? deleted.opened : undefined);
      const sink = new RecordingSink();
      const running = downloadFile(reader.session, sent.info, () => sink, { readAhead: 0 });
      while (sink.chunks.length === 0) await new Promise((r) => setTimeout(r, 5));
      await drop.session.deleteFile(key, sent.info.id);
      deleted.open();
      await rejectsWith(running, 'NOT_FOUND');
      assert.ok(sink.aborted);
    });

    test('with a revoked key: KEY_INVALID', async () => {
      const sent = await upload(drop, key, 10);
      secrets.push(sent.info.id);
      const added = await addKeyWithCli(server.dataDir, 'temp');
      secrets.push(added.key);
      await server.services.keys.reload();
      assert.equal((await runKeys(server.dataDir, ['revoke', 'temp'])).code, 0);
      await server.services.keys.reload();
      await rejectsWith(drop.session.deleteFile(added.key, sent.info.id), 'KEY_INVALID');
    });

    test('everything in the drop, and nothing elsewhere', async () => {
      const mine = await openDrop(server);
      const other = await openDrop(server);
      secrets.push(...dropSecrets(mine), ...dropSecrets(other));
      const kept = await upload(other, key, 10);
      for (const size of [1, 2, 3]) secrets.push((await upload(mine, key, size)).info.id);
      secrets.push(kept.info.id);
      assert.equal(await mine.session.deleteAll(key), 3);
      assert.deepEqual(mine.session.usage, { files: 0, bytes: 0 });
      assert.deepEqual((await mine.session.refresh()).files, []);
      assert.equal(await mine.session.deleteAll(key), 0);
      assert.deepEqual(
        (await other.session.refresh()).files.map((f) => f.id),
        [kept.info.id],
      );
      assert.match(server.logText(), /"event":"file\.deleted","reason":"all","files":3,"bytes":6/);
    });
  });

  describe('download all', () => {
    test('one file at a time; a missing file is reported and the rest continue', async () => {
      const box = await openDrop(server);
      secrets.push(...dropSecrets(box));
      const sent = [
        await upload(box, key, 10),
        await upload(box, key, 20),
        await upload(box, key, 30),
      ];
      secrets.push(...sent.map((s) => s.info.id));
      const listed = (await box.session.refresh()).files;
      await box.session.deleteFile(key, sent[1]?.info.id ?? '');

      const wire = new Wire();
      const reader = await openDrop(server, { password: box.password, fetch: wire.fetch });
      secrets.push(...dropSecrets(reader));
      const started: number[] = [];
      const sinks: BlobSink[] = [];
      const outcomes = await downloadAll(
        reader.session,
        listed,
        (meta) => {
          const sink = new BlobSink(meta.type);
          sinks.push(sink);
          return sink;
        },
        { onFileStart: (_file, position) => started.push(position) },
      );
      assert.deepEqual(started, [0, 1, 2]);
      assert.deepEqual(
        outcomes.map((o) => o.ok),
        [true, false, true],
      );
      const failed = outcomes[1];
      assert.ok(failed && !failed.ok && failed.error instanceof ApiClientError);
      assert.equal(failed.error.code, 'NOT_FOUND');
      const contents = async (sink: BlobSink | undefined) =>
        Buffer.from(await (sink?.blob() ?? new Blob([])).arrayBuffer());
      assert.deepEqual(await contents(sinks[0]), sent[0]?.bytes);
      assert.equal(sinks.length, 3, 'the failed file got a sink, which was aborted');
      assert.deepEqual(await contents(sinks[2]), sent[2]?.bytes);
      // Sequential: every chunk request of file 1 came before any of file 3.
      const order = wire.calls.filter((c) => c.method === 'GET' && /\/chunks\//.test(c.path));
      assert.deepEqual(
        order.map((c) => c.path.split('/')[2]),
        [sent[0]?.info.id, sent[1]?.info.id, sent[2]?.info.id],
      );
    });

    test('cancelling stops the run', async () => {
      const box = await openDrop(server);
      secrets.push(...dropSecrets(box));
      const sent = [await upload(box, key, 10), await upload(box, key, 20)];
      secrets.push(...sent.map((s) => s.info.id));
      const controller = new AbortController();
      const reason = new Error('stop');
      await assert.rejects(
        downloadAll(box.session, (await box.session.refresh()).files, () => new BlobSink(), {
          signal: controller.signal,
          onFileStart: (_file, position) => {
            if (position === 1) controller.abort(reason);
          },
        }),
        (err) => err === reason,
      );
    });
  });

  test('logs never contain tickets, IDs, keys or names', () => {
    assert.match(server.logText(), /file\.deleted/);
    assertLogsFree(server, [...secrets, ...dropSecrets(drop)]);
  });
});

describe('burn after download and expiry', () => {
  const clock = new TestClock();
  const GRACE = 5 * 60_000;
  let server: TestServer;
  let key: string;
  let drop: Drop;
  const secrets: string[] = [];

  before(async () => {
    server = await startTestServer({
      clock,
      setup: async (dir) => {
        key = (await addKeyWithCli(dir, 'alice')).key;
      },
    });
    drop = await openDrop(server);
    secrets.push(key);
  });
  after(() => server.close());

  test('the first full download burns the file; a download already under way finishes', async () => {
    const sent = await upload(drop, key, 4 * MiB + 1, { burn: true });
    secrets.push(sent.info.id);

    // B gets chunk 0, then stalls before chunk 1.
    const wireB = new Wire();
    const b = await openDrop(server, { password: drop.password, fetch: wireB.fetch });
    const resumeB = gate();
    wireB.hold = (call) => (chunkOf(call, 'GET') === 1 ? resumeB.opened : undefined);
    const sinkB = new RecordingSink();
    const runningB = downloadFile(b.session, sent.info, () => sinkB, { readAhead: 0 });
    while (sinkB.chunks.length === 0) await new Promise((r) => setTimeout(r, 5));

    // A downloads it all and claims it.
    const a = await openDrop(server, { password: drop.password });
    const claimedAt = clock.now();
    const gotA = await download(a, sent.info);
    assert.equal(gotA.result.claimed, true);
    assert.deepEqual(gotA.bytes, sent.bytes);
    const listed = (await drop.session.refresh()).files.find((f) => f.id === sent.info.id);
    assert.equal(listed?.claimed, true);

    // C arrives after the claim: GONE at chunk 0, nothing written, no claim.
    const wireC = new Wire();
    const c = await openDrop(server, { password: drop.password, fetch: wireC.fetch });
    const sinkC = new RecordingSink();
    await rejectsWith(
      downloadFile(c.session, sent.info, () => sinkC),
      'GONE',
    );
    assert.equal(sinkC.chunks.length, 0);
    assert.equal(wireC.count('POST', /\/claim$/), 0);

    // B, within the grace period, still gets chunk 1 and its claim is accepted as a repeat.
    clock.advance(GRACE - 1);
    resumeB.open();
    const resultB = await runningB;
    assert.equal(resultB.claimed, true);
    assert.deepEqual(Buffer.concat(sinkB.chunks), sent.bytes);
    const again = await b.session.withTicket((t) => b.api.claim(t, sent.info.id));
    assert.deepEqual(again, { deleted: true, deleteAt: claimedAt + GRACE });
    secrets.push(...[a, b, c].flatMap(dropSecrets));

    // Grace over: gone for everyone, then swept from disk.
    clock.advance(1);
    await rejectsWith(
      b.session.withTicket((t) => b.api.getChunk(t, sent.info.id, 1)),
      'GONE',
    );
    await rejectsWith(
      b.session.withTicket((t) => b.api.claim(t, sent.info.id)),
      'GONE',
    );
    assert.ok(!(await drop.session.refresh()).files.some((f) => f.id === sent.info.id));
    const report = await server.services.sweeper.run();
    assert.equal(report.burned, 1);
    assert.equal(await exists(server.services.store.paths(drop.dropKey, sent.info.id).bin), false);
    await rejectsWith(
      b.session.withTicket((t) => b.api.getChunk(t, sent.info.id, 1)),
      'NOT_FOUND',
    );
  });

  test('a claim survives a restart', async () => {
    const sent = await upload(drop, key, 4 * MiB + 1, { burn: true });
    secrets.push(sent.info.id);
    const claim = await drop.session.withTicket((t) => drop.api.claim(t, sent.info.id));
    assert.deepEqual(claim, { deleted: true, deleteAt: clock.now() + GRACE });

    const old = server;
    await old.stop();
    assert.match(old.logText(), /"event":"file\.claimed","bytes":4194305/);
    assertLogsFree(old, [...secrets, ...dropSecrets(drop)]);
    server = await startTestServer({ clock, dataDir: old.dataDir });
    drop = await openDrop(server, { password: drop.password });
    const listed = drop.session.files.find((f) => f.id === sent.info.id);
    assert.equal(listed?.claimed, true);
    await rejectsWith(
      drop.session.withTicket((t) => drop.api.getChunk(t, sent.info.id, 0)),
      'GONE',
    );
    const tail = await drop.session.withTicket((t) => drop.api.getChunk(t, sent.info.id, 1));
    assert.equal(tail.length, cipherChunkSize(sent.info.size, 1), 'still served during the grace');
  });

  test('expired files: hidden, GONE, then swept and their space freed', async () => {
    const sent = await upload(drop, key, 2 * CHUNK_SIZE, { ttlSeconds: 60 });
    secrets.push(sent.info.id);
    const before = server.services.store.totals();

    // A download that is under way when the file expires fails with GONE.
    const wire = new Wire();
    const reader = await openDrop(server, { password: drop.password, fetch: wire.fetch });
    secrets.push(...dropSecrets(reader));
    const later = gate();
    wire.hold = (call) => (chunkOf(call, 'GET') === 1 ? later.opened : undefined);
    const sink = new RecordingSink();
    const running = downloadFile(reader.session, sent.info, () => sink, { readAhead: 0 });
    while (sink.chunks.length === 0) await new Promise((r) => setTimeout(r, 5));
    clock.advance(60_000);
    later.open();
    await rejectsWith(running, 'GONE');
    assert.ok(sink.aborted);

    assert.ok(!(await drop.session.refresh()).files.some((f) => f.id === sent.info.id));
    await rejectsWith(
      drop.session.withTicket((t) => drop.api.claim(t, sent.info.id)),
      'GONE',
    );
    const report = await server.services.sweeper.run();
    assert.ok(report.expired >= 1);
    assert.equal(server.services.store.totals().bytes, before.bytes - sent.info.size);
    await rejectsWith(
      drop.session.withTicket((t) => drop.api.getChunk(t, sent.info.id, 0)),
      'NOT_FOUND',
    );
  });

  test('delete all counts only files that were still available', async () => {
    const box = await openDrop(server);
    secrets.push(...dropSecrets(box));
    const short = await upload(box, key, 10, { ttlSeconds: 60 });
    const long = await upload(box, key, 20, { ttlSeconds: 3600 });
    secrets.push(short.info.id, long.info.id);
    clock.advance(60_000);
    assert.equal(await box.session.deleteAll(key), 1);
    assert.equal(server.services.store.recordsOf(box.dropKey).length, 0, 'both are gone');
  });

  test('logs never contain tickets, IDs, keys or names', () => {
    assert.match(server.logText(), /sweep\.done/); // the server restarted above
    assertLogsFree(server, [...secrets, ...dropSecrets(drop)]);
  });
});
