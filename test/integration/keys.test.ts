/**
 * Upload keys end to end: the real CLI binary, and a running server picking up its changes.
 */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, open, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { devNull, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { KEYS_FILE, type KeyRecord, UPLOAD_KEY_PATTERN } from '../../server/domain/keys.ts';
import type { FileRecord } from '../../server/domain/records.ts';
import {
  type ErrorBody,
  type KeyCheckResponse,
  type PublicConfig,
  ROUTES,
} from '../../shared/contract.ts';
import { addKeyWithCli, runKeys } from '../helpers/cli.ts';
import { TestClock } from '../helpers/clock.ts';
import {
  assertLogsFree,
  begin,
  cancel,
  complete,
  dropSecrets,
  openDrop,
  rejectsWith,
  sendChunks,
} from '../helpers/drops.ts';
import { newDropKey, sampleRecord, writeDropFile, writeInstanceFile } from '../helpers/fixtures.ts';
import { startTestServer, type TestServer } from '../helpers/server.ts';

const run = promisify(execFile);
const CLI = join(import.meta.dirname, '../../server/cli.ts');
const MiB = 1024 ** 2;
const GiB = 1024 ** 3;

async function checkKey(server: TestServer, key?: string) {
  const res = await fetch(`${server.url}${ROUTES.keyCheck}`, {
    method: 'POST',
    headers: key === undefined ? {} : { 'x-upload-key': key },
  });
  const body = (await res.json()) as KeyCheckResponse | ErrorBody;
  return { status: res.status, body, code: 'error' in body ? body.error.code : undefined };
}

async function uploadsEnabled(server: TestServer): Promise<boolean> {
  const res = await fetch(`${server.url}${ROUTES.config}`);
  return ((await res.json()) as PublicConfig).uploadsEnabled;
}

async function waitFor(condition: () => Promise<boolean>, timeoutMs = 3000): Promise<number> {
  const start = Date.now();
  while (!(await condition())) {
    if (Date.now() - start > timeoutMs) throw new Error(`condition not met within ${timeoutMs} ms`);
    await sleep(25);
  }
  return Date.now() - start;
}

describe('the keys CLI binary', () => {
  let dir: string;
  before(async () => {
    dir = await mkdtemp(join(tmpdir(), 'dead-drop-cli-bin-'));
  });
  after(() => rm(dir, { recursive: true, force: true }));
  const env = () => ({ PATH: process.env.PATH ?? '', DD_DATA_DIR: dir });

  test('KEY=$(dead-drop keys add …) captures exactly the key', async () => {
    const { stdout, stderr } = await run(process.execPath, [CLI, 'keys', 'add', 'alice'], {
      env: env(),
    });
    assert.match(stdout, /^ddk_[\w-]{43}\n$/);
    assert.match(stderr, /Added upload key "alice"/);
    const list = await run(process.execPath, [CLI, 'keys', 'list'], { env: env() });
    assert.match(list.stdout, /alice\s+active/);
  });

  test('exit codes: 2 for usage, 1 for failures', async () => {
    await assert.rejects(run(process.execPath, [CLI, 'keys'], { env: env() }), { code: 2 });
    await assert.rejects(run(process.execPath, [CLI, 'keys', 'revoke', 'nobody'], { env: env() }), {
      code: 1,
    });
  });
});

describe('a server with no keys', () => {
  let server: TestServer;
  before(async () => {
    server = await startTestServer();
  });
  after(() => server.close());

  test('has uploads disabled, whatever key is offered', async () => {
    assert.equal(await uploadsEnabled(server), false);
    for (const key of [undefined, `ddk_${'A'.repeat(43)}`]) {
      const reply = await checkKey(server, key);
      assert.equal(reply.status, 403);
      assert.equal(reply.code, 'UPLOADS_DISABLED');
    }
  });
});

describe('hot reload at the production poll interval', () => {
  let server: TestServer;
  before(async () => {
    server = await startTestServer({ keysPollMs: 2000 });
  });
  after(() => server.close());

  test('a new key works within 3 s', async () => {
    const { key } = await addKeyWithCli(server.dataDir, 'alice');
    const elapsed = await waitFor(async () => (await checkKey(server, key)).status === 200, 3000);
    assert.ok(elapsed <= 3000);
    assert.equal(await uploadsEnabled(server), true);
  });
});

describe('key lifecycle', () => {
  const clock = new TestClock(Date.now());
  let server: TestServer;
  let alice: { key: string; record: KeyRecord };
  let bob: { key: string; record: KeyRecord };
  let carol: { key: string; record: KeyRecord };
  const files: Record<'alice' | 'bob', { dropKey: string; record: FileRecord }[]> = {
    alice: [],
    bob: [],
  };

  before(async () => {
    server = await startTestServer({
      clock,
      setup: async (dataDir) => {
        await writeInstanceFile(dataDir);
        alice = await addKeyWithCli(dataDir, 'alice', '--live', '10MiB');
        bob = await addKeyWithCli(dataDir, 'bob');
        carol = await addKeyWithCli(dataDir, 'carol', '--expires', '1h');
        const [d1, d2] = [newDropKey(), newDropKey()];
        // alice has files in two drops; one of those drops also holds bob's file.
        for (const [who, dropKey, size] of [
          ['alice', d1, 1 * MiB],
          ['alice', d2, 2 * MiB],
          ['bob', d2, 5],
        ] as const) {
          const record = sampleRecord(clock.now(), {
            keyId: (who === 'alice' ? alice : bob).record.id,
            size,
          });
          await writeDropFile(dataDir, dropKey, record);
          files[who].push({ dropKey, record });
        }
      },
    });
  });
  after(() => server.close());

  const onDisk = async ({ dropKey, record }: { dropKey: string; record: FileRecord }) =>
    (await readdir(join(server.dataDir, 'drops', dropKey))).includes(`${record.id}.bin`);

  test('a valid key reports its remaining quotas', async () => {
    assert.equal(await uploadsEnabled(server), true);
    const reply = await checkKey(server, alice.key);
    assert.equal(reply.status, 200);
    assert.deepEqual(reply.body, {
      ok: true,
      remainingDailyBytes: 5 * GiB,
      remainingLiveBytes: 10 * MiB - 3 * MiB,
      remainingLiveFiles: 10_000 - 2, // alice has two files stored
      expiresAt: null,
    });
    const carolReply = await checkKey(server, carol.key);
    assert.equal((carolReply.body as KeyCheckResponse).expiresAt, carol.record.expiresAt);
  });

  test('uploads in progress count against what remains, until they are released', async () => {
    const drop = await openDrop(server);
    const remaining = async () => {
      const r = (await checkKey(server, alice.key)).body as KeyCheckResponse;
      return [r.remainingDailyBytes, r.remainingLiveBytes, r.remainingLiveFiles];
    };
    const { uploadId } = await begin(drop, alice.key, 2 * MiB);
    assert.deepEqual(await remaining(), [5 * GiB - 2 * MiB, 10 * MiB - 3 * MiB - 2 * MiB, 9997]);
    await cancel(drop, uploadId);
    assert.deepEqual(await remaining(), [5 * GiB, 10 * MiB - 3 * MiB, 9998]);
  });

  test('missing, malformed and unknown keys', async () => {
    const missing = await checkKey(server);
    assert.deepEqual([missing.status, missing.code], [401, 'KEY_REQUIRED']);
    for (const key of ['nope', alice.key.slice(0, -2), `ddk_${'A'.repeat(43)}`]) {
      const reply = await checkKey(server, key);
      assert.deepEqual([reply.status, reply.code], [403, 'KEY_INVALID']);
    }
  });

  test('an expired key is refused as expired, from its expiry instant on', async () => {
    clock.advance((carol.record.expiresAt ?? 0) - clock.now() - 1);
    assert.equal((await checkKey(server, carol.key)).status, 200);
    clock.advance(1);
    const reply = await checkKey(server, carol.key);
    assert.deepEqual([reply.status, reply.code], [403, 'KEY_EXPIRED']);
    assert.equal((await checkKey(server, alice.key)).status, 200);
  });

  test('a revoked key is refused at once; its files stay without --purge', async () => {
    assert.equal((await runKeys(server.dataDir, ['revoke', 'bob'])).code, 0);
    await waitFor(async () => (await checkKey(server, bob.key)).code === 'KEY_INVALID');
    assert.ok(await onDisk(files.bob[0] as (typeof files.bob)[0]));
  });

  test('a broken keys.json keeps the previous keys', async () => {
    const path = join(server.dataDir, KEYS_FILE);
    const good = await readFile(path, 'utf8');
    await writeFile(path, '{"version": 1, "keys": [');
    await waitFor(async () => server.logs.some((l) => l.event === 'keys.invalid'));
    assert.equal((await checkKey(server, alice.key)).status, 200);
    assert.equal((await checkKey(server, bob.key)).code, 'KEY_INVALID', 'still revoked');
    await writeFile(path, good);
  });

  test("--purge deletes that key's files and nobody else's", async () => {
    assert.equal((await runKeys(server.dataDir, ['revoke', 'alice', '--purge'])).code, 0);
    // The purge deletes the files one after another and logs once the last is gone: waiting for
    // the first file alone left the others to a race the full suite's load could lose.
    await waitFor(async () =>
      server.logs.some((l) => l.event === 'keys.purged' && l.keyId === alice.record.id),
    );
    for (const f of files.alice) assert.equal(await onDisk(f), false);
    assert.ok(await onDisk(files.bob[0] as (typeof files.bob)[0]), "bob's file survives");

    const { store } = server.services;
    assert.deepEqual(store.filesOfKey(alice.record.id), []);
    const bobFile = files.bob[0];
    assert.deepEqual(
      (await store.listFiles(bobFile?.dropKey ?? '')).map((f) => f.id),
      [bobFile?.record.id],
    );

    const purged = server.logs.find((l) => l.event === 'keys.purged');
    assert.deepEqual([purged?.keyId, purged?.files, purged?.bytes], [alice.record.id, 2, 3 * MiB]);
  });

  test('with every key revoked or expired, uploads are disabled again', async () => {
    assert.equal(await uploadsEnabled(server), false);
    assert.equal((await checkKey(server, alice.key)).code, 'UPLOADS_DISABLED');
  });

  // Last: covers every request above.
  test('logs never contain keys or their hashes', () => {
    const logs = server.logText();
    assert.match(logs, /keys\.loaded/);
    for (const k of [alice, bob, carol]) {
      assert.match(k.key, UPLOAD_KEY_PATTERN);
      assert.ok(!logs.includes(k.key) && !logs.includes(k.record.sha256));
    }
  });
});

describe('key checks are rate limited', () => {
  let server: TestServer;
  let key: string;
  before(async () => {
    server = await startTestServer({
      env: { DD_SESSIONS_PER_IP_HOUR: '1' },
      setup: async (dataDir) => {
        key = (await addKeyWithCli(dataDir, 'alice')).key;
      },
    });
  });
  after(() => server.close());

  test('4 checks per allowed session, then 429', async () => {
    for (let i = 0; i < 4; i++) assert.equal((await checkKey(server, key)).status, 200);
    const limited = await checkKey(server, key);
    assert.deepEqual([limited.status, limited.code], [429, 'RATE_LIMITED']);
  });
});

describe('a purge while an upload is being published', () => {
  // publish() fsyncs the .part, renames it to .bin, then writes the record, whose temp file is the
  // second fsync. A purge can land in either window.
  const windows = [
    [1, 'the .part is fsynced'],
    [2, 'the record is written'],
  ] as const;
  for (const [fsync, window] of windows) {
    test(`wins while ${window}: the upload is refused and leaves nothing (review I3)`, async () => {
      let key = '';
      const server = await startTestServer({
        setup: async (dir) => {
          key = (await addKeyWithCli(dir, 'mallory')).key;
        },
      });
      const handle = await open(devNull, 'r');
      const proto = Object.getPrototypeOf(handle) as { sync: (...args: unknown[]) => unknown };
      await handle.close();
      const sync = proto.sync;
      try {
        const drop = await openDrop(server);
        const { uploadId, fileId } = await begin(drop, key, 10);
        await sendChunks(drop, uploadId, 10);

        // That fsync waits until the purge has run (the keys CLI's own fsyncs come after it).
        let calls = 0;
        let reached = (): void => undefined;
        const atFsync = new Promise<void>((resolve) => {
          reached = resolve;
        });
        let purged = (): void => undefined;
        const purgeDone = new Promise<void>((resolve) => {
          purged = resolve;
        });
        proto.sync = function (this: unknown, ...args: unknown[]) {
          if (++calls !== fsync) return sync.apply(this, args);
          reached();
          return purgeDone.then(() => sync.apply(this, args));
        };
        const completing = complete(drop, key, uploadId);
        await atFsync;
        assert.equal((await runKeys(server.dataDir, ['revoke', 'mallory', '--purge'])).code, 0);
        await server.services.keys.reload();
        purged();

        await rejectsWith(completing, 'KEY_INVALID');
        assert.deepEqual(await server.services.store.listFiles(drop.dropKey), []);
        const folder = dirname(server.services.store.paths(drop.dropKey, fileId).bin);
        // No .part, .bin, record or temp file of it.
        assert.deepEqual(
          (await readdir(folder)).filter((name) => name.startsWith(fileId)),
          [],
        );
        assertLogsFree(server, [key, uploadId, fileId, ...dropSecrets(drop)]);
      } finally {
        proto.sync = sync;
        await server.close();
      }
    });
  }
});
