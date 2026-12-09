/**
 * Every limit an upload can hit, each at its exact boundary, plus the ways an upload can end
 * without completing: disk floor, idle purge, server restart, key revoked, expired or purged.
 * Each scenario runs its own server with only the limit under test set tight.
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { Env } from '../../server/config.ts';
import { MIN_FILE_CHARGE } from '../../server/domain/records.ts';
import type { DiskSpace, StatDisk } from '../../server/domain/uploads.ts';
import type { CreateUploadRequest, CreateUploadResponse, FileInfo } from '../../shared/contract.ts';
import { cipherSize } from '../../shared/layout.ts';
import { addKeyWithCli, runKeys } from '../helpers/cli.ts';
import { TestClock } from '../helpers/clock.ts';
import {
  assertLogsFree,
  begin,
  cancel,
  complete,
  type Drop,
  dropSecrets,
  openDrop,
  partFiles,
  rejectsWith,
  sendChunks,
} from '../helpers/drops.ts';
import { startTestServer, type TestServer, type TestServerOptions } from '../helpers/server.ts';

/** Generous limits, so only the one a test tightens can bind. */
const ROOMY: Env = {
  DD_MAX_FILE_BYTES: '1MiB',
  DD_MAX_DROP_BYTES: '10MiB',
  DD_MAX_DROP_FILES: '100',
  DD_MAX_TOTAL_BYTES: '100MiB',
  DD_MIN_FREE_BYTES: '0',
  DD_MIN_FREE_PERCENT: '0',
  DD_ACTIVE_UPLOADS_PER_IP: '100',
  DD_UPLOADS_PER_IP_HOUR: '10000',
  DD_SESSIONS_PER_IP_HOUR: '1000',
};

interface Scenario {
  readonly env?: Env;
  /** label → extra `keys add` options; default: one plain key "alice". */
  readonly keys?: Readonly<Record<string, readonly string[]>>;
  readonly server?: Omit<TestServerOptions, 'env' | 'setup'>;
}

class Ctx {
  readonly keys: Record<string, string> = {};
  private readonly drops: Drop[] = [];
  private readonly ids: string[] = [];
  server!: TestServer;

  key(label = 'alice'): string {
    const key = this.keys[label];
    assert.ok(key, `no key ${label}`);
    return key;
  }

  async open(password?: string): Promise<Drop> {
    const drop = await openDrop(this.server, password === undefined ? {} : { password });
    this.drops.push(drop);
    return drop;
  }

  async begin(
    drop: Drop,
    size: number,
    label = 'alice',
    overrides: Partial<CreateUploadRequest> = {},
  ): Promise<CreateUploadResponse> {
    const created = await begin(drop, this.key(label), size, overrides);
    this.ids.push(created.uploadId, created.fileId);
    return created;
  }

  async publish(drop: Drop, size: number, label = 'alice'): Promise<FileInfo> {
    const { uploadId } = await this.begin(drop, size, label);
    await sendChunks(drop, uploadId, size);
    return complete(drop, this.key(label), uploadId);
  }

  secrets(): string[] {
    return [...Object.values(this.keys), ...this.ids, ...this.drops.flatMap(dropSecrets)];
  }
}

/** Runs `body` against a fresh server, then checks its logs and always shuts it down. */
async function scenario(options: Scenario, body: (ctx: Ctx) => Promise<void>): Promise<void> {
  const ctx = new Ctx();
  ctx.server = await startTestServer({
    ...options.server,
    env: { ...ROOMY, ...options.env },
    setup: async (dir) => {
      for (const [label, extra] of Object.entries(options.keys ?? { alice: [] })) {
        ctx.keys[label] = (await addKeyWithCli(dir, label, ...extra)).key;
      }
    },
  });
  try {
    await body(ctx);
    // Exactly one partial file per upload still in progress: nothing orphaned, nothing lost.
    const parts = await partFiles(ctx.server.dataDir);
    assert.equal(parts.length, ctx.server.services.uploads.active);
    assertLogsFree(ctx.server, ctx.secrets());
  } finally {
    await ctx.server.close();
  }
}

/** A statfs stub the test can turn. */
function disk(initial: DiskSpace): { stat: StatDisk; set(space: DiskSpace): void } {
  let current = initial;
  return {
    stat: async () => current,
    set: (space) => {
      current = space;
    },
  };
}

const HOUR = 3_600_000;
/** What an empty file counts for in the byte quotas. */
const K = MIN_FILE_CHARGE;

describe('quotas, each at its exact boundary', () => {
  test('QUOTA_FILE_SIZE: DD_MAX_FILE_BYTES', () =>
    scenario({ env: { DD_MAX_FILE_BYTES: '100' } }, async (ctx) => {
      const drop = await ctx.open();
      await ctx.begin(drop, 100);
      await rejectsWith(ctx.begin(drop, 101), 'QUOTA_FILE_SIZE');
    }));

  test('QUOTA_DROP_FILES counts stored files and uploads in progress', () =>
    scenario({ env: { DD_MAX_DROP_FILES: '3' } }, async (ctx) => {
      const drop = await ctx.open();
      await ctx.publish(drop, 1);
      await ctx.publish(drop, 0);
      const { uploadId } = await ctx.begin(drop, 1);
      await rejectsWith(ctx.begin(drop, 1), 'QUOTA_DROP_FILES');
      await ctx.begin(await ctx.open(), 1); // per drop, not global
      await cancel(drop, uploadId);
      await ctx.publish(drop, 1);
      await rejectsWith(ctx.begin(drop, 0), 'QUOTA_DROP_FILES');
    }));

  // Files above MIN_FILE_CHARGE count as their size, so the byte quotas' own edges show.
  test('QUOTA_DROP_BYTES counts stored bytes and reservations', () =>
    scenario({ env: { DD_MAX_DROP_BYTES: '30000', DD_MAX_FILE_BYTES: '30000' } }, async (ctx) => {
      const drop = await ctx.open();
      await ctx.publish(drop, 10_000);
      const reserved = await ctx.begin(drop, 10_000);
      await rejectsWith(ctx.begin(drop, 10_001), 'QUOTA_DROP_BYTES');
      await ctx.begin(drop, 10_000);
      await rejectsWith(ctx.begin(drop, 0), 'QUOTA_DROP_BYTES');
      // Completing hands the reservation over to the stored file: still full.
      await sendChunks(drop, reserved.uploadId, 10_000);
      await complete(drop, ctx.key(), reserved.uploadId);
      await rejectsWith(ctx.begin(drop, 0), 'QUOTA_DROP_BYTES');
      await ctx.begin(await ctx.open(), 30_000);
    }));

  test('QUOTA_KEY_DAILY: per-key --daily, over a rolling 24 h', () => {
    const clock = new TestClock(); // starts on the hour
    return scenario(
      { keys: { alice: ['--daily', '30000'], bob: [] }, server: { clock } },
      async (ctx) => {
        const [a, b] = [await ctx.open(), await ctx.open()];
        await ctx.publish(a, 20_000);
        const reserved = await ctx.begin(b, 10_000);
        const err = await rejectsWith(ctx.begin(a, 1), 'QUOTA_KEY_DAILY');
        assert.equal(err.status, 429);
        await ctx.begin(a, 1, 'bob'); // per key
        await cancel(b, reserved.uploadId);
        await ctx.begin(b, 10_000);
        await rejectsWith(ctx.begin(b, 1), 'QUOTA_KEY_DAILY');

        // The 20,000 published at 12:00 count until 12:00 the next day; tickets renew meanwhile.
        clock.advance(24 * HOUR - 1);
        await rejectsWith(ctx.begin(a, 1), 'QUOTA_KEY_DAILY');
        clock.advance(1);
        await rejectsWith(ctx.begin(a, 20_001), 'QUOTA_KEY_DAILY'); // 10,000 still reserved
        await ctx.begin(a, 20_000);
      },
    );
  });

  test('QUOTA_KEY_LIVE: per-key --live, across drops', () =>
    scenario({ keys: { alice: ['--live', '30000'], bob: [] } }, async (ctx) => {
      const [a, b] = [await ctx.open(), await ctx.open()];
      await ctx.publish(a, 20_000);
      const reserved = await ctx.begin(b, 10_000);
      await rejectsWith(ctx.begin(a, 1), 'QUOTA_KEY_LIVE');
      await ctx.begin(a, 1, 'bob');
      await cancel(b, reserved.uploadId);
      await ctx.publish(b, 10_000);
      await rejectsWith(ctx.begin(b, 0), 'QUOTA_KEY_LIVE');
    }));

  test('QUOTA_KEY_LIVE: per-key --files and DD_KEY_LIVE_FILES, across drops', () =>
    scenario(
      { env: { DD_KEY_LIVE_FILES: '3' }, keys: { alice: ['--files', '2'], bob: [] } },
      async (ctx) => {
        const [a, b] = [await ctx.open(), await ctx.open()];
        await ctx.publish(a, 0); // empty files count too: they are what this limit is for
        const reserved = await ctx.begin(b, 0);
        await rejectsWith(ctx.begin(a, 0), 'QUOTA_KEY_LIVE');
        await cancel(b, reserved.uploadId);
        await ctx.publish(b, 5);
        await rejectsWith(ctx.begin(b, 0), 'QUOTA_KEY_LIVE');

        // bob has the server's default of 3.
        await ctx.publish(a, 0, 'bob');
        await ctx.publish(b, 0, 'bob');
        await ctx.begin(b, 0, 'bob');
        await rejectsWith(ctx.begin(a, 0, 'bob'), 'QUOTA_KEY_LIVE');
      },
    ));

  test('QUOTA_GLOBAL: DD_MAX_TOTAL_BYTES across drops and keys', () =>
    scenario(
      {
        env: {
          DD_MAX_TOTAL_BYTES: '50000',
          DD_MAX_DROP_BYTES: '50000',
          DD_MAX_FILE_BYTES: '50000',
        },
        keys: { alice: [], bob: [] },
      },
      async (ctx) => {
        await ctx.publish(await ctx.open(), 20_000);
        await ctx.begin(await ctx.open(), 20_000, 'bob');
        const c = await ctx.open();
        const err = await rejectsWith(ctx.begin(c, 10_001), 'QUOTA_GLOBAL');
        assert.equal(err.status, 507);
        await ctx.begin(c, 10_000);
        await rejectsWith(ctx.begin(c, 0, 'bob'), 'QUOTA_GLOBAL');
      },
    ));

  test('QUOTA_GLOBAL: DD_MAX_TOTAL_FILES, uploads in progress included', () =>
    scenario(
      { env: { DD_MAX_TOTAL_FILES: '3', DD_MAX_DROP_FILES: '3' }, keys: { alice: [], bob: [] } },
      async (ctx) => {
        // Empty files: the file count limits them however little room they take.
        await ctx.publish(await ctx.open(), 0);
        await ctx.publish(await ctx.open(), 0, 'bob');
        const c = await ctx.open();
        const { uploadId } = await ctx.begin(c, 0);
        const err = await rejectsWith(ctx.begin(await ctx.open(), 0, 'bob'), 'QUOTA_GLOBAL');
        assert.equal(err.status, 507);
        await cancel(c, uploadId);
        await ctx.begin(c, 0, 'bob');
      },
    ));

  test('two uploads racing for the last free space: exactly one wins', { timeout: 20_000 }, () => {
    // statfs is the only await before the quota check; hold both requests there until both
    // have arrived, so they really do check concurrently.
    let waiting: (() => void)[] = [];
    let barrier = 0;
    const statDisk: StatDisk = async () => {
      if (barrier > 0) {
        await new Promise<void>((resolve) => {
          waiting.push(resolve);
          if (waiting.length === barrier) {
            for (const release of waiting) release();
            waiting = [];
            barrier = 0;
          }
        });
      }
      return { free: 2 ** 40, total: 2 ** 41 };
    };
    return scenario(
      {
        env: {
          DD_MAX_TOTAL_BYTES: '50000',
          DD_MAX_DROP_BYTES: '50000',
          DD_MAX_FILE_BYTES: '50000',
        },
        keys: { alice: [], bob: [] },
        server: { statDisk },
      },
      async (ctx) => {
        for (let round = 0; round < 3; round++) {
          const [a, b] = [await ctx.open(), await ctx.open()];
          barrier = 2;
          const results = await Promise.allSettled([
            ctx.begin(a, 30_000, 'alice'),
            ctx.begin(b, 30_000, 'bob'),
          ]);
          const won = results.filter((r) => r.status === 'fulfilled');
          const lost = results.filter((r) => r.status === 'rejected');
          assert.equal(won.length, 1, `round ${round}`);
          assert.equal(lost.length, 1);
          await rejectsWith(Promise.reject(lost[0]?.reason), 'QUOTA_GLOBAL');
          const winner = results[0]?.status === 'fulfilled' ? a : b;
          const { uploadId } = (won[0] as PromiseFulfilledResult<CreateUploadResponse>).value;
          await cancel(winner, uploadId);
        }
      },
    );
  });

  test('every byte quota counts a file as at least MIN_FILE_CHARGE, an empty one too', () =>
    scenario(
      {
        env: {
          DD_MAX_FILE_BYTES: '1KiB',
          DD_MAX_DROP_BYTES: String(2 * K),
          DD_MAX_TOTAL_BYTES: String(6 * K),
        },
        keys: { alice: [], daily: ['--daily', String(2 * K)], live: ['--live', String(2 * K)] },
      },
      async (ctx) => {
        assert.equal(K, 8192);
        // A drop: a stored empty file and an empty one in progress fill 16 KiB.
        const drop = await ctx.open();
        await ctx.publish(drop, 0);
        await ctx.begin(drop, 0);
        await rejectsWith(ctx.begin(drop, 0), 'QUOTA_DROP_BYTES');
        // A key's volume over 24 hours, and what it has stored.
        for (const [label, code] of [
          ['daily', 'QUOTA_KEY_DAILY'],
          ['live', 'QUOTA_KEY_LIVE'],
        ] as const) {
          await ctx.publish(await ctx.open(), 0, label);
          await ctx.begin(await ctx.open(), 0, label);
          await rejectsWith(ctx.begin(await ctx.open(), 0, label), code);
        }
        // The server: six empty files, three stored and three in progress, are 48 KiB.
        await rejectsWith(ctx.begin(await ctx.open(), 0), 'QUOTA_GLOBAL');
        assert.deepEqual(ctx.server.services.store.totals(), { files: 3, bytes: 3 * K });
      },
    ));
});

describe('disk floor', () => {
  test('DISK_LOW at init: max(DD_MIN_FREE_BYTES, DD_MIN_FREE_PERCENT), minus pending writes', () => {
    const space = disk({ free: 0, total: 0 });
    return scenario(
      {
        env: { DD_MIN_FREE_BYTES: '30000', DD_MIN_FREE_PERCENT: '10' },
        server: { statDisk: space.stat },
      },
      async (ctx) => {
        const drop = await ctx.open();
        // 10 % of 400,000 = 40,000 beats 30,000.
        space.set({ free: 40_000 + cipherSize(10_000), total: 400_000 });
        const err = await rejectsWith(ctx.begin(drop, 10_001), 'DISK_LOW');
        assert.equal(err.status, 507);
        const first = await ctx.begin(drop, 10_000);
        // Its bytes aren't written yet, so they still count against free space.
        await rejectsWith(ctx.begin(drop, 0), 'DISK_LOW');
        await sendChunks(drop, first.uploadId, 10_000);
        // Written: the disk filled. An empty file still needs MIN_FILE_CHARGE free.
        space.set({ free: 40_000 + K - 1, total: 400_000 });
        await rejectsWith(ctx.begin(drop, 0), 'DISK_LOW');
        space.set({ free: 40_000 + K, total: 400_000 });
        const second = await ctx.begin(drop, 0);
        // And one in progress holds on to its MIN_FILE_CHARGE until it is written.
        space.set({ free: 40_000 + 2 * K - 1, total: 400_000 });
        await rejectsWith(ctx.begin(drop, 0), 'DISK_LOW');
        await cancel(drop, first.uploadId);
        await cancel(drop, second.uploadId);

        // 10 % of 200,000 = 20,000 loses to 30,000.
        space.set({ free: 30_000 + cipherSize(10_000), total: 200_000 });
        await rejectsWith(ctx.begin(drop, 10_001), 'DISK_LOW');
        await ctx.begin(drop, 10_000);
      },
    );
  });

  test('DISK_LOW when free inodes would drop below DD_MIN_FREE_PERCENT of them', () => {
    // A 10 % floor of 1000 inodes is 100; a new upload takes two, one in progress one more.
    const space = disk({ free: 2 ** 40, total: 2 ** 41, freeFiles: 102, totalFiles: 1000 });
    return scenario(
      { env: { DD_MIN_FREE_PERCENT: '10' }, server: { statDisk: space.stat } },
      async (ctx) => {
        const drop = await ctx.open();
        const first = await ctx.begin(drop, 0);
        await rejectsWith(ctx.begin(drop, 0), 'DISK_LOW');
        space.set({ free: 2 ** 40, total: 2 ** 41, freeFiles: 103, totalFiles: 1000 });
        await ctx.begin(drop, 0);
        await cancel(drop, first.uploadId);
        // A filesystem without inode counts (btrfs reports zeros) isn't checked.
        space.set({ free: 2 ** 40, total: 2 ** 41, freeFiles: 0, totalFiles: 0 });
        await ctx.begin(drop, 0);
      },
    );
  });

  test('DISK_LOW mid-upload: the chunk that finds the disk full aborts its upload', () => {
    const space = disk({ free: 2 ** 40, total: 2 ** 41 });
    const chunk = cipherSize(100);
    return scenario(
      {
        env: { DD_MIN_FREE_BYTES: '1000', DD_MIN_FREE_PERCENT: '0' },
        // statfs again once 2.5 chunks have been written since the last look.
        server: { statDisk: space.stat, diskRecheckBytes: Math.floor(chunk * 2.5) },
      },
      async (ctx) => {
        const drop = await ctx.open();
        const uploads = [
          await ctx.begin(drop, 100),
          await ctx.begin(drop, 100),
          await ctx.begin(drop, 100),
        ];
        space.set({ free: 1000 + chunk - 1, total: 2 ** 41 });
        await sendChunks(drop, uploads[0]?.uploadId ?? '', 100);
        await sendChunks(drop, uploads[1]?.uploadId ?? '', 100);
        await rejectsWith(sendChunks(drop, uploads[2]?.uploadId ?? '', 100), 'DISK_LOW');
        await rejectsWith(sendChunks(drop, uploads[2]?.uploadId ?? '', 100), 'NOT_FOUND');
        assert.equal(ctx.server.services.uploads.active, 2);
        assert.match(ctx.server.logText(), /"event":"upload\.aborted","reason":"disk"/);
        // The others already have their bytes on disk and can still complete.
        await complete(drop, ctx.key(), uploads[0]?.uploadId ?? '');
        await complete(drop, ctx.key(), uploads[1]?.uploadId ?? '');
      },
    );
  });
});

describe('uploads that never complete', () => {
  test('an idle upload is purged after DD_PARTIAL_IDLE, freeing its reservation', () => {
    const clock = new TestClock();
    return scenario(
      { env: { DD_PARTIAL_IDLE: '2m', DD_MAX_DROP_FILES: '1' }, server: { clock } },
      async (ctx) => {
        const drop = await ctx.open();
        const { uploads } = ctx.server.services;
        const { uploadId } = await ctx.begin(drop, 10);
        clock.advance(60_000);
        await sendChunks(drop, uploadId, 10); // activity resets the idle timer
        clock.advance(120_000 - 1);
        assert.equal(await uploads.sweepIdle(), 0);
        clock.advance(1);
        assert.equal(await uploads.sweepIdle(), 1);
        await rejectsWith(complete(drop, ctx.key(), uploadId), 'NOT_FOUND');
        assert.equal(uploads.active, 0);
        assert.match(ctx.server.logText(), /"event":"upload\.aborted","reason":"idle"/);
        await ctx.publish(drop, 10); // the drop's only slot is free again
      },
    );
  });

  test('a server restart drops uploads in progress and their reservations', async () => {
    const env = { ...ROOMY, DD_MAX_DROP_FILES: '1' };
    let key = '';
    const first = await startTestServer({
      env,
      setup: async (dir) => {
        key = (await addKeyWithCli(dir, 'alice')).key;
      },
    });
    let second: TestServer | undefined;
    try {
      const before = await openDrop(first);
      const { uploadId, fileId } = await begin(before, key, 100);
      await sendChunks(before, uploadId, 100);
      assert.equal((await partFiles(first.dataDir)).length, 1);
      await first.stop();

      second = await startTestServer({ env, dataDir: first.dataDir });
      assert.deepEqual(await partFiles(second.dataDir), []);
      const after = await openDrop(second, { password: before.password });
      await rejectsWith(sendChunks(after, uploadId, 100), 'NOT_FOUND');
      await rejectsWith(complete(after, key, uploadId), 'NOT_FOUND');
      const { uploadId: again } = await begin(after, key, 100);
      await sendChunks(after, again, 100);
      const file = await complete(after, key, again);
      assert.deepEqual(
        (await after.session.refresh()).files.map((f) => f.id),
        [file.id],
      );
      const secrets = [key, uploadId, fileId, again, ...dropSecrets(before), ...dropSecrets(after)];
      assertLogsFree(first, secrets);
      assertLogsFree(second, secrets);
    } finally {
      await (second ?? first).close();
    }
  });

  test('a key revoked mid-upload stops its next chunk and its completion', () =>
    scenario({ keys: { alice: [], bob: [], carol: [] } }, async (ctx) => {
      const drop = await ctx.open();
      const { keys } = ctx.server.services;
      const viaAlice = await ctx.begin(drop, 10, 'alice');
      const viaBob = await ctx.begin(drop, 10, 'bob');
      await sendChunks(drop, viaAlice.uploadId, 10);

      for (const label of ['alice', 'bob']) {
        assert.equal((await runKeys(ctx.server.dataDir, ['revoke', label])).code, 0);
      }
      await keys.reload();
      await rejectsWith(complete(drop, ctx.key('alice'), viaAlice.uploadId), 'KEY_INVALID');
      await rejectsWith(sendChunks(drop, viaBob.uploadId, 10), 'KEY_INVALID');
      for (const { uploadId } of [viaAlice, viaBob]) {
        await rejectsWith(sendChunks(drop, uploadId, 10), 'NOT_FOUND');
      }
      assert.equal(ctx.server.services.uploads.active, 0);
      assert.deepEqual((await drop.session.refresh()).files, []);
      await ctx.publish(drop, 10, 'carol');
    }));

  test('a key that expires mid-upload stops it with KEY_EXPIRED', async () => {
    const clock = new TestClock();
    await scenario({ keys: {}, server: { clock } }, async (ctx) => {
      const added = await runKeys(ctx.server.dataDir, ['add', 'dana', '--expires', '1h'], {
        now: clock.now(),
      });
      assert.equal(added.code, 0);
      ctx.keys.dana = added.stdout.trim();
      await ctx.server.services.keys.reload();
      const drop = await ctx.open();
      const { uploadId } = await ctx.begin(drop, 10, 'dana');
      clock.advance(HOUR);
      await rejectsWith(sendChunks(drop, uploadId, 10), 'KEY_EXPIRED');
      await rejectsWith(sendChunks(drop, uploadId, 10), 'NOT_FOUND');
      assert.equal(ctx.server.services.uploads.active, 0);
    });
  });

  test('revoke --purge also aborts the key’s uploads in progress', () =>
    scenario({ keys: { alice: [], bob: [] } }, async (ctx) => {
      const drop = await ctx.open();
      await ctx.publish(drop, 10, 'alice');
      const kept = await ctx.publish(drop, 10, 'bob');
      const { uploadId } = await ctx.begin(drop, 10, 'alice');
      const other = await ctx.begin(drop, 10, 'bob');
      assert.equal((await runKeys(ctx.server.dataDir, ['revoke', 'alice', '--purge'])).code, 0);
      await ctx.server.services.keys.reload();
      await rejectsWith(sendChunks(drop, uploadId, 10), 'NOT_FOUND');
      assert.match(
        ctx.server.logText(),
        /"event":"keys\.purged".*"files":1,"bytes":10,"aborted":1/,
      );
      await sendChunks(drop, other.uploadId, 10);
      const done = await complete(drop, ctx.key('bob'), other.uploadId);
      assert.deepEqual(
        (await drop.session.refresh()).files.map((f) => f.id).sort(),
        [kept.id, done.id].sort(),
      );
    }));
});

describe('per-client upload limits', () => {
  test('DD_ACTIVE_UPLOADS_PER_IP caps uploads in progress', () =>
    scenario({ env: { DD_ACTIVE_UPLOADS_PER_IP: '2' } }, async (ctx) => {
      const [a, b] = [await ctx.open(), await ctx.open()];
      const first = await ctx.begin(a, 10);
      const second = await ctx.begin(b, 10);
      await rejectsWith(ctx.begin(a, 10), 'RATE_LIMITED');
      await cancel(a, first.uploadId);
      const third = await ctx.begin(a, 10);
      await rejectsWith(ctx.begin(b, 10), 'RATE_LIMITED');
      await sendChunks(b, second.uploadId, 10);
      await complete(b, ctx.key(), second.uploadId);
      await ctx.begin(b, 10);
      await cancel(a, third.uploadId);
    }));

  test('DD_UPLOADS_PER_IP_HOUR caps upload starts, with Retry-After', () =>
    scenario({ env: { DD_UPLOADS_PER_IP_HOUR: '3' } }, async (ctx) => {
      const drop = await ctx.open();
      for (let i = 0; i < 3; i++) await cancel(drop, (await ctx.begin(drop, 1)).uploadId);
      const err = await rejectsWith(ctx.begin(drop, 1), 'RATE_LIMITED');
      assert.ok((err.retryAfterSeconds ?? 0) > 0);
      ctx.server.services.rateLog.flush(); // refusals are logged once a minute, with a count
      assert.match(ctx.server.logText(), /"event":"rate\.limited","bucket":"uploads","count":1\}/);
    }));
});
