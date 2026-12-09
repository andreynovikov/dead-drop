/**
 * Uploading end to end: the browser's own upload code (web/src/core/upload.ts) encrypts and sends
 * files to a real server, and we decrypt what landed on disk. Then the protocol's edges: init
 * validation, chunk validation, idempotent re-sends, completion and cancellation.
 */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { access, open, readFile, stat } from 'node:fs/promises';
import { devNull } from 'node:os';
import { after, before, describe, test } from 'node:test';
import { COMPLETED_KEEP_MS } from '../../server/domain/uploads.ts';
import { CHUNK_SIZE, ROUTES, UPLOAD_KEY_HEADER } from '../../shared/contract.ts';
import { type Bytes, base64urlDecode, base64urlEncode } from '../../shared/encoding.ts';
import { chunkCount, cipherChunkOffset, cipherChunkSize, cipherSize } from '../../shared/layout.ts';
import { decryptFileChunk, decryptMeta, deriveFileKey } from '../../web/src/core/crypto.ts';
import { type UploadProgress, uploadFile } from '../../web/src/core/upload.ts';
import { addKeyWithCli } from '../helpers/cli.ts';
import { TestClock } from '../helpers/clock.ts';
import {
  assertLogsFree,
  begin,
  cancel,
  complete,
  type Drop,
  dropSecrets,
  fakeChunk,
  fakeUpload,
  openDrop,
  partFiles,
  rejectsWith,
  sendChunks,
} from '../helpers/drops.ts';
import { rawRequest, startTestServer, type TestServer } from '../helpers/server.ts';

const LAST_MODIFIED = Date.UTC(2026, 0, 2, 3, 4, 5);

function file(size: number, name: string, type = 'application/octet-stream'): File {
  return new File([randomBytes(size)], name, { type, lastModified: LAST_MODIFIED });
}

async function exists(path: string): Promise<boolean> {
  return access(path).then(
    () => true,
    () => false,
  );
}

describe('uploads', () => {
  let server: TestServer;
  let key: string;
  let otherKey: string;
  let drop: Drop;
  const secrets: string[] = [];

  before(async () => {
    server = await startTestServer({
      setup: async (dir) => {
        key = (await addKeyWithCli(dir, 'alice')).key;
        otherKey = (await addKeyWithCli(dir, 'bob')).key;
      },
    });
    drop = await openDrop(server);
    secrets.push(key, otherKey);
  });
  after(() => server.close());

  describe('round trip through the browser code', () => {
    const cases = [
      { size: 0, name: 'empty.txt', type: 'text/plain' },
      { size: 1, name: 'one byte ✓.bin', type: '' },
      { size: CHUNK_SIZE + 1, name: 'Отчёт 2026.pdf', type: 'application/pdf' },
    ];

    for (const { size, name, type } of cases) {
      test(`${size} B: encrypted on the way in, decryptable from disk`, async () => {
        const source = file(size, name, type);
        const plaintext = new Uint8Array(await source.arrayBuffer());
        const progress: UploadProgress[] = [];
        const info = await uploadFile(drop.session, source, {
          key,
          ttlSeconds: 3600,
          burn: size === 1,
          onProgress: (p) => progress.push(p),
        });
        secrets.push(info.id, name);

        assert.equal(info.size, size);
        assert.equal(info.burn, size === 1);
        assert.equal(info.claimed, false);
        assert.equal(info.expiresAt - info.createdAt, 3600 * 1000);
        assert.deepEqual(progress[0], { sentBytes: 0, totalBytes: size });
        assert.deepEqual(progress.at(-1), { sentBytes: size, totalBytes: size });
        // One event to start, then one per acknowledged chunk, never going backwards.
        assert.equal(progress.length, chunkCount(size) + 1);
        for (let i = 1; i < progress.length; i++) {
          assert.ok((progress[i]?.sentBytes ?? 0) >= (progress[i - 1]?.sentBytes ?? 0));
        }

        // Listed, with metadata only the password holder can read.
        const listed = (await drop.session.refresh()).files.find((f) => f.id === info.id);
        assert.deepEqual(listed, info);
        const salt = base64urlDecode(info.fileSalt);
        const meta = await decryptMeta(drop.session.keys, salt, info.meta);
        // The file's own date stays on the device (review I1).
        assert.deepEqual(meta, { v: 1, name, type, size, lastModified: 0 });

        // The stored file is exactly the layout's ciphertext, and decrypts to the original.
        const paths = server.services.store.paths(drop.dropKey, info.id);
        const stored = new Uint8Array(await readFile(paths.bin));
        assert.equal(stored.length, cipherSize(size));
        if (size >= 32) assert.equal(containsRun(stored, plaintext), false, 'plaintext on disk');
        const fileKey = await deriveFileKey(drop.session.keys, salt);
        const parts: Bytes[] = [];
        for (let i = 0; i < chunkCount(size); i++) {
          const at = cipherChunkOffset(size, i);
          const chunk = stored.subarray(at, at + cipherChunkSize(size, i));
          parts.push(await decryptFileChunk(fileKey, size, i, new Uint8Array(chunk)));
        }
        assert.deepEqual(Buffer.concat(parts), Buffer.from(plaintext));
        assert.equal(await exists(paths.part), false);
        assert.equal(server.services.uploads.active, 0);
      });
    }

    test('the drop usage counts plaintext bytes', async () => {
      const { usage } = await drop.session.refresh();
      assert.deepEqual(usage, { files: 3, bytes: 0 + 1 + CHUNK_SIZE + 1 });
    });
  });

  describe('init validation', () => {
    test('ttlSeconds must be a whole number from 60 to DD_MAX_TTL', async () => {
      const max = 7 * 24 * 3600;
      for (const ttlSeconds of [59, max + 1, 3600.5, 0, -1]) {
        await rejectsWith(begin(drop, key, 1, { ttlSeconds }), 'TTL_INVALID');
      }
      for (const ttlSeconds of ['3600', null] as unknown as number[]) {
        await rejectsWith(begin(drop, key, 1, { ttlSeconds }), 'TTL_INVALID');
      }
      for (const ttlSeconds of [60, max]) {
        const { uploadId } = await begin(drop, key, 1, { ttlSeconds });
        await cancel(drop, uploadId);
      }
    });

    test('chunkCount must match size', async () => {
      await rejectsWith(begin(drop, key, CHUNK_SIZE, { chunkCount: 2 }), 'BAD_REQUEST');
      await rejectsWith(begin(drop, key, CHUNK_SIZE + 1, { chunkCount: 1 }), 'BAD_REQUEST');
      await rejectsWith(begin(drop, key, 0, { chunkCount: 0 }), 'BAD_REQUEST');
    });

    test('fileSalt and meta must have the encrypted shapes', async () => {
      const bad = { fileSalt: ['', 'A'.repeat(21), 'A'.repeat(23), `${'A'.repeat(21)}+`] };
      for (const fileSalt of bad.fileSalt) {
        await rejectsWith(begin(drop, key, 1, { fileSalt }), 'BAD_REQUEST');
      }
      for (const meta of ['', 'A'.repeat(20), `${'A'.repeat(60)}=`, 'A'.repeat(4097)]) {
        await rejectsWith(begin(drop, key, 1, { meta }), 'BAD_REQUEST');
      }
    });

    test('size must be a non-negative safe integer', async () => {
      for (const size of [-1, 1.5, 2 ** 53]) {
        await rejectsWith(
          drop.session.withTicket((t) =>
            drop.api.createUpload(t, key, { ...fakeUpload(1), size, chunkCount: 1 }),
          ),
          'BAD_REQUEST',
        );
      }
    });

    test('needs both a session ticket and an upload key', async () => {
      const body = JSON.stringify(fakeUpload(1));
      const json = { 'content-type': 'application/json' };
      const noTicket = await fetch(`${server.url}${ROUTES.uploads}`, {
        method: 'POST',
        headers: { ...json, [UPLOAD_KEY_HEADER]: key },
        body,
      });
      assert.equal(noTicket.status, 401);
      const noKey = await fetch(`${server.url}${ROUTES.uploads}`, {
        method: 'POST',
        headers: { ...json, authorization: `Bearer ${drop.session.ticket}` },
        body,
      });
      assert.equal(
        ((await noKey.json()) as { error: { code: string } }).error.code,
        'KEY_REQUIRED',
      );
      await rejectsWith(
        drop.session.withTicket((t) =>
          drop.api.createUpload(t, `ddk_${'A'.repeat(43)}`, fakeUpload(1)),
        ),
        'KEY_INVALID',
      );
      assert.equal(server.services.uploads.active, 0);
    });
  });

  describe('chunks', () => {
    const size = 100;

    test('must have exactly the layout length', async () => {
      const { uploadId } = await begin(drop, key, size);
      for (const length of [0, cipherChunkSize(size, 0) - 1, cipherChunkSize(size, 0) + 1]) {
        await rejectsWith(
          drop.session.withTicket((t) =>
            drop.api.putChunk(t, uploadId, 0, new Uint8Array(randomBytes(length))),
          ),
          'BAD_CHUNK',
        );
      }
      // A rejected chunk isn't received.
      await rejectsWith(complete(drop, key, uploadId), 'UPLOAD_INCOMPLETE');
      await cancel(drop, uploadId);
    });

    test('a wrong-length re-send is rejected before it touches the stored chunk', async () => {
      const { uploadId, fileId } = await begin(drop, key, size);
      const good = fakeChunk(size, 0);
      await drop.session.withTicket((t) => drop.api.putChunk(t, uploadId, 0, good));
      for (const length of [1, cipherChunkSize(size, 0) - 1]) {
        await rejectsWith(
          drop.session.withTicket((t) =>
            drop.api.putChunk(t, uploadId, 0, new Uint8Array(randomBytes(length))),
          ),
          'BAD_CHUNK',
        );
      }
      await complete(drop, key, uploadId);
      const stored = await readFile(server.services.store.paths(drop.dropKey, fileId).bin);
      assert.deepEqual(new Uint8Array(stored), good);
      secrets.push(fileId);
    });

    test('must have an index inside the file', async () => {
      const { uploadId } = await begin(drop, key, size);
      const put = (index: string) =>
        rawRequest(
          server.url,
          'PUT',
          ROUTES.uploadChunk(uploadId, index),
          {
            authorization: `Bearer ${drop.session.ticket}`,
            'content-type': 'application/octet-stream',
            'content-length': String(cipherChunkSize(size, 0)),
          },
          fakeChunk(size, 0),
        );
      for (const index of ['1', '-1', 'x', '1e0', '0x0', '9999999999']) {
        const res = await put(index);
        assert.equal(res.status, 400, index);
        assert.match(res.body, /BAD_CHUNK/, index);
      }
      assert.equal((await put('0')).status, 204);
      await cancel(drop, uploadId);
    });

    test('must declare Content-Length (no chunked transfer encoding)', async () => {
      const { uploadId } = await begin(drop, key, size);
      const res = await rawRequest(
        server.url,
        'PUT',
        ROUTES.uploadChunk(uploadId, 0),
        {
          authorization: `Bearer ${drop.session.ticket}`,
          'content-type': 'application/octet-stream',
          'transfer-encoding': 'chunked',
        },
        fakeChunk(size, 0),
      );
      assert.equal(res.status, 400);
      assert.match(res.body, /BAD_CHUNK/);
      assert.match(res.body, /Content-Length/);
      await cancel(drop, uploadId);
    });

    test('an upload takes at most 4 writes per chunk, then it is cancelled', async () => {
      const { uploadId, fileId } = await begin(drop, key, size);
      for (let i = 0; i < 4; i++) await sendChunks(drop, uploadId, size);
      await rejectsWith(sendChunks(drop, uploadId, size), 'BAD_CHUNK');
      await rejectsWith(sendChunks(drop, uploadId, size), 'NOT_FOUND');
      assert.equal(await exists(server.services.store.paths(drop.dropKey, fileId).part), false);
    });

    test('can be re-sent: the last copy wins and is counted once', async () => {
      const { uploadId, fileId } = await begin(drop, key, size);
      await sendChunks(drop, uploadId, size);
      const final = fakeChunk(size, 0);
      await drop.session.withTicket((t) => drop.api.putChunk(t, uploadId, 0, final));
      const info = await complete(drop, key, uploadId);
      assert.equal(info.id, fileId);
      const stored = await readFile(server.services.store.paths(drop.dropKey, fileId).bin);
      assert.deepEqual(new Uint8Array(stored), final);
      secrets.push(fileId);
    });

    test('a chunk the disk takes in short writes is still stored whole', async () => {
      // One write may write less than asked (review L17): here no write takes more than 1000 bytes.
      const handle = await open(devNull, 'r');
      const proto = Object.getPrototypeOf(handle) as { write: (...args: unknown[]) => unknown };
      await handle.close();
      const write = proto.write;
      let shortened = 0;
      proto.write = function (this: unknown, ...args: unknown[]) {
        const [buffer, offset, length, position] = args;
        if (typeof length !== 'number' || length <= 1000) return write.apply(this, args);
        shortened++;
        return write.call(this, buffer, offset, 1000, position);
      };
      const big = CHUNK_SIZE + 5000;
      const chunks = [0, 1].map((index) => fakeChunk(big, index));
      try {
        const { uploadId, fileId } = await begin(drop, key, big);
        for (const [index, chunk] of chunks.entries()) {
          await drop.session.withTicket((t) => drop.api.putChunk(t, uploadId, index, chunk));
        }
        await complete(drop, key, uploadId);
        secrets.push(fileId);
        const stored = await readFile(server.services.store.paths(drop.dropKey, fileId).bin);
        // Not deepEqual: its diff of two 4 MiB arrays takes minutes.
        assert.ok(
          stored.equals(Buffer.concat(chunks)),
          'the stored file differs from what was sent',
        );
      } finally {
        proto.write = write;
      }
      assert.ok(shortened > 0, 'the server wrote through FileHandle.write');
    });

    test("another drop's upload is indistinguishable from a missing one", async () => {
      const { uploadId, fileId } = await begin(drop, key, size);
      const other = await openDrop(server);
      secrets.push(...dropSecrets(other));
      await rejectsWith(sendChunks(other, uploadId, size), 'NOT_FOUND');
      await rejectsWith(complete(other, key, uploadId), 'NOT_FOUND');
      await rejectsWith(
        other.session.withTicket((t) => other.api.cancelUpload(t, uploadId)),
        'NOT_FOUND',
      );
      await rejectsWith(sendChunks(drop, 'A'.repeat(22), size), 'NOT_FOUND');
      await rejectsWith(sendChunks(drop, 'not-an-id', size), 'NOT_FOUND');
      // Untouched by the attempts:
      await sendChunks(drop, uploadId, size);
      assert.equal((await complete(drop, key, uploadId)).id, fileId);
      secrets.push(fileId);
    });
  });

  describe('completion', () => {
    const size = 10;

    test('needs every chunk', async () => {
      const big = CHUNK_SIZE + 1;
      const { uploadId } = await begin(drop, key, big);
      await rejectsWith(complete(drop, key, uploadId), 'UPLOAD_INCOMPLETE');
      await sendChunks(drop, uploadId, big, [1]);
      await rejectsWith(complete(drop, key, uploadId), 'UPLOAD_INCOMPLETE');
      await sendChunks(drop, uploadId, big, [0]);
      secrets.push((await complete(drop, key, uploadId)).id);
    });

    test('needs the key that started the upload', async () => {
      const { uploadId } = await begin(drop, key, size);
      await sendChunks(drop, uploadId, size);
      await rejectsWith(complete(drop, otherKey, uploadId), 'KEY_INVALID');
      const noKey = await fetch(`${server.url}${ROUTES.uploadComplete(uploadId)}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${drop.session.ticket}` },
      });
      assert.equal(noKey.status, 401);
      secrets.push((await complete(drop, key, uploadId)).id);
    });

    test('closes the upload: no more chunks, nothing to cancel', async () => {
      const { uploadId } = await begin(drop, key, size);
      await sendChunks(drop, uploadId, size);
      secrets.push((await complete(drop, key, uploadId)).id);
      await rejectsWith(sendChunks(drop, uploadId, size), 'NOT_FOUND');
      await rejectsWith(cancel(drop, uploadId), 'NOT_FOUND');
    });

    test('a repeat (its reply was lost) gets the same file, for that drop and key only', async () => {
      const { uploadId } = await begin(drop, key, size);
      await sendChunks(drop, uploadId, size);
      const file = await complete(drop, key, uploadId);
      secrets.push(file.id);
      assert.deepEqual(await complete(drop, key, uploadId), file);
      const listed = (await drop.session.refresh()).files.filter((f) => f.id === file.id);
      assert.equal(listed.length, 1, 'published once');
      const other = await openDrop(server);
      secrets.push(...dropSecrets(other));
      await rejectsWith(complete(other, key, uploadId), 'NOT_FOUND');
      await rejectsWith(complete(drop, otherKey, uploadId), 'KEY_INVALID');
    });
  });

  describe('a repeated start (the same requestId)', () => {
    const size = 10;

    test('gets the upload the first one started, and reserves nothing more', async () => {
      const body = fakeUpload(size, {
        requestId: base64urlEncode(new Uint8Array(randomBytes(16))),
      });
      const first = await begin(drop, key, size, body);
      const active = server.services.uploads.active;
      assert.deepEqual(await begin(drop, key, size, body), first);
      assert.equal(server.services.uploads.active, active);
      // In another drop, the same requestId is another upload.
      const other = await openDrop(server);
      secrets.push(...dropSecrets(other));
      const elsewhere = await begin(other, key, size, body);
      assert.notEqual(elsewhere.uploadId, first.uploadId);
      await cancel(other, elsewhere.uploadId);
      // The same requestId for another file is refused, as is a malformed one.
      await rejectsWith(begin(drop, key, size, { ...body, ttlSeconds: 120 }), 'BAD_REQUEST');
      await rejectsWith(begin(drop, key, size, { requestId: 'nope' }), 'BAD_REQUEST');
      await cancel(drop, first.uploadId);
      // Once that upload is gone, the requestId starts a new one.
      const again = await begin(drop, key, size, body);
      assert.notEqual(again.uploadId, first.uploadId);
      await cancel(drop, again.uploadId);
    });
  });

  describe('cancellation', () => {
    test('deletes the partial file and forgets the upload', async () => {
      const size = 1000;
      const { uploadId, fileId } = await begin(drop, key, size);
      const part = server.services.store.paths(drop.dropKey, fileId).part;
      assert.equal((await stat(part)).size, cipherSize(size));
      await sendChunks(drop, uploadId, size);
      await cancel(drop, uploadId);
      assert.equal(await exists(part), false);
      await rejectsWith(sendChunks(drop, uploadId, size), 'NOT_FOUND');
      await rejectsWith(complete(drop, key, uploadId), 'NOT_FOUND');
      await rejectsWith(cancel(drop, uploadId), 'NOT_FOUND');
      assert.equal(
        (await drop.session.refresh()).files.some((f) => f.id === fileId),
        false,
      );
    });
  });

  test('nothing is left half-done', async () => {
    assert.equal(server.services.uploads.active, 0);
    assert.deepEqual(await partFiles(server.dataDir), []);
  });

  test('logs never contain tickets, IDs, keys, names or the client address', () => {
    assert.match(server.logText(), /upload\.completed/);
    assertLogsFree(server, [...secrets, ...dropSecrets(drop)]);
  });
});

/** Whether `needle`'s first 32 bytes appear verbatim in `haystack` (plaintext leaking to disk). */
function containsRun(haystack: Uint8Array, needle: Uint8Array): boolean {
  const probe = Buffer.from(needle.subarray(0, 32));
  return Buffer.from(haystack).includes(probe);
}

describe('a completed upload is remembered', () => {
  const clock = new TestClock();
  let server: TestServer;
  let key: string;
  const secrets: string[] = [];

  before(async () => {
    server = await startTestServer({
      clock,
      setup: async (dir) => {
        key = (await addKeyWithCli(dir, 'alice')).key;
      },
    });
    secrets.push(key);
  });
  after(() => server.close());

  test('for 10 minutes; then a repeated completion is NOT_FOUND', async () => {
    const drop = await openDrop(server);
    secrets.push(...dropSecrets(drop));
    const { uploadId } = await begin(drop, key, 10);
    await sendChunks(drop, uploadId, 10);
    const file = await complete(drop, key, uploadId);
    secrets.push(uploadId, file.id);
    clock.advance(COMPLETED_KEEP_MS - 1);
    assert.deepEqual(await complete(drop, key, uploadId), file);
    clock.advance(1);
    await rejectsWith(complete(drop, key, uploadId), 'NOT_FOUND');
  });

  test('logs never contain tickets, IDs or keys', () => {
    assertLogsFree(server, secrets);
  });
});
