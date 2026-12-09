/**
 * GET /status (review M8): answered only to a request from the machine itself that no proxy
 * forwarded, it reports what stops every new upload, and the figures behind it.
 */
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { MIN_FILE_CHARGE as K } from '../../server/domain/records.ts';
import type { DiskSpace } from '../../server/domain/uploads.ts';
import type { StatusResponse } from '../../shared/contract.ts';
import { addKeyWithCli } from '../helpers/cli.ts';
import {
  assertLogsFree,
  begin,
  cancel,
  type Drop,
  dropSecrets,
  openDrop,
  rejectsWith,
} from '../helpers/drops.ts';
import { startTestServer, type TestServer } from '../helpers/server.ts';

const GiB = 1024 ** 3;

async function get(url: string, init: RequestInit = {}) {
  const res = await fetch(url, init);
  return { status: res.status, allow: res.headers.get('allow'), text: await res.text() };
}

describe('GET /status', () => {
  let server: TestServer;
  let key = '';
  const secrets: string[] = [];
  let disk: DiskSpace = { free: 10 * GiB, total: 100 * GiB, freeFiles: 1000, totalFiles: 10_000 };
  const status = async (): Promise<StatusResponse> => {
    const res = await get(`${server.appUrl}status`);
    assert.equal(res.status, 200);
    return JSON.parse(res.text) as StatusResponse;
  };
  const open = async (): Promise<Drop> => {
    const drop = await openDrop(server);
    secrets.push(...dropSecrets(drop));
    return drop;
  };

  before(async () => {
    server = await startTestServer({
      env: {
        DD_MIN_FREE_BYTES: '1GiB',
        DD_MIN_FREE_PERCENT: '5',
        DD_MAX_TOTAL_FILES: '3',
        DD_MAX_DROP_FILES: '3',
        DD_EMPTY_OPENS_PER_HOUR: '6', // one empty-drop open in 10 minutes
      },
      statDisk: async () => disk,
      setup: async (dir) => {
        key = (await addKeyWithCli(dir, 'alice')).key;
      },
    });
    secrets.push(key);
  });
  after(() => server.close());

  test('reports the room left, and what stops every new upload', async () => {
    const config = server.services.config;
    assert.deepEqual(await status(), {
      ok: true,
      version: server.services.version,
      refusing: [],
      uploads: { enabled: true, inProgress: 0 },
      stored: { files: 0, maxFiles: 3, bytes: 0, maxBytes: config.limits.maxTotalBytes },
      // 5 % of 100 GiB beats 1 GiB; 5 % of the inodes.
      disk: { freeBytes: 10 * GiB, floorBytes: 5 * GiB, freeInodes: 1000, floorInodes: 500 },
      pow: { difficulty: 8, floor: 8 },
    });

    // An upload in progress holds its share of everything.
    const drop = await open();
    const first = await begin(drop, key, 100);
    secrets.push(first.uploadId, first.fileId);
    let now = await status();
    assert.deepEqual(now.uploads, { enabled: true, inProgress: 1 });
    assert.deepEqual([now.stored.files, now.stored.bytes], [1, K]);
    assert.deepEqual([now.disk.freeBytes, now.disk.freeInodes], [10 * GiB - K, 999]);

    // The disk floor: an empty file would no longer fit, so every upload is refused.
    disk = { ...disk, free: 5 * GiB + 2 * K };
    assert.deepEqual((await status()).refusing, []);
    disk = { ...disk, free: 5 * GiB + 2 * K - 1 };
    now = await status();
    assert.deepEqual([now.ok, now.refusing], [false, ['DISK_LOW']]);
    await rejectsWith(begin(drop, key, 0), 'DISK_LOW');
    // The inodes: a new file takes two, beside one for the record of each upload in progress.
    disk = { ...disk, free: 10 * GiB, freeFiles: 503 };
    assert.deepEqual((await status()).refusing, []);
    disk = { ...disk, freeFiles: 502 };
    assert.deepEqual((await status()).refusing, ['DISK_LOW']);

    // The cap on files, and both at once, each named once.
    disk = { ...disk, freeFiles: 1000 };
    const more = [await begin(drop, key, 0), await begin(drop, key, 0)];
    secrets.push(...more.flatMap((u) => [u.uploadId, u.fileId]));
    now = await status();
    assert.deepEqual([now.ok, now.refusing, now.stored.files], [false, ['QUOTA_GLOBAL'], 3]);
    await rejectsWith(begin(await open(), key, 0), 'QUOTA_GLOBAL');
    disk = { ...disk, free: 0, freeFiles: 0 };
    assert.deepEqual((await status()).refusing, ['QUOTA_GLOBAL', 'DISK_LOW']);
    disk = { ...disk, free: 10 * GiB, freeFiles: 1000 };
    for (const upload of [first, ...more]) await cancel(drop, upload.uploadId);
    assert.deepEqual((await status()).refusing, []);

    // Two empty drops opened in 10 minutes are twice the budget: a surge.
    assert.deepEqual((await status()).pow, { difficulty: 9, floor: 8 });
  });

  test('answers no request a proxy forwarded, nor any but GET and HEAD', async () => {
    const unknown = await get(`${server.appUrl}no-such-path`);
    assert.equal(unknown.status, 404);
    for (const header of ['x-real-ip', 'x-forwarded-for', 'forwarded']) {
      const forwarded = await get(`${server.appUrl}status`, { headers: { [header]: '127.0.0.1' } });
      assert.deepEqual(forwarded, unknown, header);
    }
    // A forwarded POST gets what a POST to an unknown path gets; a local one, the route's answer.
    const post = { method: 'POST', headers: { 'x-real-ip': '203.0.113.7' } };
    assert.deepEqual(
      await get(`${server.appUrl}status`, post),
      await get(`${server.appUrl}no-such-path`, post),
    );
    const local = await get(`${server.appUrl}status`, { method: 'POST' });
    assert.deepEqual([local.status, local.allow], [405, 'GET, HEAD']);
    const head = await get(`${server.appUrl}status`, { method: 'HEAD' });
    assert.deepEqual([head.status, head.text], [200, '']);
  });

  test('logs never contain keys, IDs or drop secrets', () => {
    assertLogsFree(server, secrets);
  });
});

describe('GET /status under a base path', () => {
  let server: TestServer;
  before(async () => {
    server = await startTestServer({ env: { DD_BASE_PATH: '/x' } });
  });
  after(() => server.close());

  test('lives below it, like /healthz', async () => {
    const below = await get(`${server.appUrl}status`);
    assert.equal(below.status, 200);
    assert.equal((JSON.parse(below.text) as StatusResponse).ok, true);
    assert.equal((await get(`${server.url}/status`)).status, 404);
  });
});
