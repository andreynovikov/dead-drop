/**
 * The sweeper frees what listings and downloads already treat as gone: expired files, burn files
 * past their grace period, idle uploads, leftovers of purged keys, and empty drop folders.
 */
import assert from 'node:assert/strict';
import { access, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { DROPS_DIR } from '../../server/domain/instance.ts';
import { MIN_FILE_CHARGE } from '../../server/domain/records.ts';
import { addKeyWithCli, readKeys, runKeys } from '../helpers/cli.ts';
import { TestClock } from '../helpers/clock.ts';
import {
  assertLogsFree,
  begin,
  complete,
  type Drop,
  dropSecrets,
  openDrop,
  sendChunks,
} from '../helpers/drops.ts';
import { sampleRecord, writeDropFile } from '../helpers/fixtures.ts';
import { startTestServer, type TestServer } from '../helpers/server.ts';

const GRACE = 5 * 60_000;

async function publish(drop: Drop, key: string, size: number, ttlSeconds: number, burn = false) {
  const { uploadId } = await begin(drop, key, size, { ttlSeconds, burn });
  await sendChunks(drop, uploadId, size);
  return complete(drop, key, uploadId);
}

async function dropFolders(server: TestServer): Promise<string[]> {
  return (await readdir(join(server.dataDir, DROPS_DIR))).sort();
}

describe('the sweeper', () => {
  test('one pass frees expired, burned, idle and empty; a second pass finds nothing', async () => {
    const clock = new TestClock();
    let key = '';
    const server = await startTestServer({
      clock,
      env: { DD_PARTIAL_IDLE: '2m' },
      setup: async (dir) => {
        key = (await addKeyWithCli(dir, 'alice')).key;
      },
    });
    try {
      const [a, b, c] = [await openDrop(server), await openDrop(server), await openDrop(server)];
      const kept = await publish(a, key, 100, 3600);
      const expiring = await publish(a, key, 200, 60);
      const burned = await publish(a, key, 300, 3600, true);
      const lonely = await publish(b, key, 400, 60);
      const idle = await begin(c, key, 500);
      await a.session.withTicket((t) => a.api.claim(t, burned.id));
      assert.deepEqual(await dropFolders(server), [a.dropKey, b.dropKey, c.dropKey].sort());

      clock.advance(GRACE);
      const report = await server.services.sweeper.run();
      assert.deepEqual(report, {
        expired: 2,
        burned: 1,
        purged: 0,
        bytes: 200 + 300 + 400,
        idleUploads: 1,
        emptyDrops: 2,
      });
      assert.deepEqual(await dropFolders(server), [a.dropKey]);
      assert.deepEqual(
        (await readdir(join(server.dataDir, DROPS_DIR, a.dropKey))).sort(),
        [`${kept.id}.bin`, `${kept.id}.json`].sort(),
      );
      assert.deepEqual(server.services.store.totals().bytes, MIN_FILE_CHARGE); // 100 B, as counted
      assert.equal(server.services.uploads.active, 0);

      assert.deepEqual(await server.services.sweeper.run(), {
        expired: 0,
        burned: 0,
        purged: 0,
        bytes: 0,
        idleUploads: 0,
        emptyDrops: 0,
      });
      assert.equal(server.logText().match(/"event":"sweep\.done"/g)?.length, 1, 'quiet when idle');
      assertLogsFree(server, [
        key,
        idle.uploadId,
        ...[kept, expiring, burned, lonely].map((f) => f.id),
        ...[a, b, c].flatMap(dropSecrets),
      ]);
    } finally {
      await server.close();
    }
  });

  test('finishes a purge that was cut short', async () => {
    let key = '';
    const server = await startTestServer({
      setup: async (dir) => {
        key = (await addKeyWithCli(dir, 'alice')).key;
        await addKeyWithCli(dir, 'mallory');
      },
    });
    try {
      const drop = await openDrop(server);
      const kept = await publish(drop, key, 10, 3600);
      assert.equal((await runKeys(server.dataDir, ['revoke', 'mallory', '--purge'])).code, 0);
      await server.services.keys.reload();
      const mallory = (await readKeys(server.dataDir)).keys.find((k) => k.label === 'mallory');
      assert.ok(mallory?.purge);

      // As if the purge had failed half-way: one of mallory's files is still there.
      const left = sampleRecord(Date.now(), { keyId: mallory.id, size: 7 });
      await writeDropFile(server.dataDir, drop.dropKey, left);
      server.services.store.addRecord(drop.dropKey, left);

      const report = await server.services.sweeper.run();
      assert.equal(report.purged, 1);
      assert.equal(report.bytes, 7);
      assert.deepEqual(
        (await server.services.store.listFiles(drop.dropKey)).map((f) => f.id),
        [kept.id],
      );
      assertLogsFree(server, [key, kept.id, left.id, ...dropSecrets(drop)]);
    } finally {
      await server.close();
    }
  });

  test('a key purged while the server was down: the restart deletes its files unread', async () => {
    let [alice, mallory] = ['', ''];
    const before = await startTestServer({
      setup: async (dir) => {
        alice = (await addKeyWithCli(dir, 'alice')).key;
        mallory = (await addKeyWithCli(dir, 'mallory')).key;
      },
    });
    let server = before;
    try {
      const drop = await openDrop(before);
      const kept = await publish(drop, alice, 10, 3600);
      const doomed = await publish(drop, mallory, 20, 3600);
      await before.stop();
      assert.equal((await runKeys(before.dataDir, ['revoke', 'mallory', '--purge'])).code, 0);
      server = await startTestServer({ dataDir: before.dataDir });

      const rebuilt = server.logs.find((l) => l.event === 'store.rebuilt');
      assert.deepEqual([rebuilt?.files, rebuilt?.purged], [1, 1]);
      const [keysAt = -1, filesAt = -1] = ['keys.loaded', 'store.rebuilt'].map((event) =>
        server.logs.findIndex((l) => l.event === event),
      );
      assert.ok(keysAt !== -1 && keysAt < filesAt, 'the keys are read first');
      assert.deepEqual(
        (await readdir(join(server.dataDir, DROPS_DIR, drop.dropKey))).sort(),
        [`${kept.id}.bin`, `${kept.id}.json`].sort(),
      );
      assert.equal(server.services.store.totals().bytes, MIN_FILE_CHARGE); // 10 B, as counted
      for (const s of [before, server]) {
        assertLogsFree(s, [alice, mallory, kept.id, doomed.id, ...dropSecrets(drop)]);
      }
    } finally {
      await server.close(); // `before` itself if the restart never happened
    }
  });

  test('runs by itself on its interval; concurrent runs share one pass', async () => {
    const clock = new TestClock();
    let key = '';
    const server = await startTestServer({
      clock,
      sweepIntervalMs: 20,
      setup: async (dir) => {
        key = (await addKeyWithCli(dir, 'alice')).key;
      },
    });
    try {
      const first = server.services.sweeper.run();
      assert.equal(server.services.sweeper.run(), first);
      await first;

      const drop = await openDrop(server);
      const file = await publish(drop, key, 10, 60);
      clock.advance(60_000);
      const bin = server.services.store.paths(drop.dropKey, file.id).bin;
      const onDisk = () =>
        access(bin).then(
          () => true,
          () => false,
        );
      for (let waited = 0; await onDisk(); waited += 10) {
        assert.ok(waited < 3000, 'the timer never swept');
        await sleep(10);
      }
      assert.equal(server.services.store.totals().files, 0);
      assertLogsFree(server, [key, file.id, ...dropSecrets(drop)]);
    } finally {
      await server.close();
    }
  });
});
