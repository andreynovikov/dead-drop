import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';
import {
  FRESH_LOCK_MS,
  LockedError,
  MAX_HOLD_MS,
  takeOver,
  withLockFile,
} from '../../../server/lib/lock-file.ts';

describe('withLockFile', () => {
  let dir: string;
  let lock: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'dead-drop-lock-'));
    lock = join(dir, 'keys.json.lock');
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  /** Writes a lock as another process would, `ageMs` ago. */
  const plant = async (content: string, ageMs: number) => {
    await writeFile(lock, content);
    const at = new Date(Date.now() - ageMs);
    await utimes(lock, at, at);
  };
  const deadPid = () => spawnSync(process.execPath, ['-e', '']).pid;
  const STALE = FRESH_LOCK_MS + 1000;

  test('holds the lock (with our PID) while running, then releases it', async () => {
    const result = await withLockFile(lock, async () => {
      assert.match(await readFile(lock, 'utf8'), new RegExp(`^${process.pid} [0-9a-f]{16}\\n$`));
      return 42;
    });
    assert.equal(result, 42);
    assert.deepEqual(await readdir(dir), []);
  });

  test('releases the lock when the work fails', async () => {
    await assert.rejects(
      withLockFile(lock, async () => {
        throw new Error('boom');
      }),
      /boom/,
    );
    assert.deepEqual(await readdir(dir), []);
  });

  test('refuses while a live process holds it, and leaves its lock alone', async () => {
    await plant(`${process.pid}\n`, STALE);
    let ran = false;
    await assert.rejects(
      withLockFile(lock, async () => {
        ran = true;
      }),
      LockedError,
    );
    assert.equal(ran, false);
    assert.equal((await readFile(lock, 'utf8')).trim(), String(process.pid));
  });

  test('nested use in one process is refused (no re-entrancy)', async () => {
    await assert.rejects(
      withLockFile(lock, () => withLockFile(lock, async () => undefined)),
      LockedError,
    );
  });

  test('takes over the lock of a process that died, once it is no longer fresh', async () => {
    const dead = deadPid();
    // Fresh: the PID may live in another PID namespace (docker run next to docker exec).
    await plant(`${dead}\n`, FRESH_LOCK_MS - 1000);
    await assert.rejects(
      withLockFile(lock, async () => undefined),
      /taken over once 10 s old/,
    );
    await plant(`${dead}\n`, STALE);
    assert.equal(await withLockFile(lock, async () => 'ok'), 'ok');
    assert.deepEqual(await readdir(dir), [], 'no temp file or guard left');
  });

  test('an empty lock is respected while fresh, taken over once stale', async () => {
    await writeFile(lock, '');
    await assert.rejects(
      withLockFile(lock, async () => undefined),
      LockedError,
    );
    await plant('', STALE);
    assert.equal(await withLockFile(lock, async () => 'ok'), 'ok');
  });

  test('a lock older than any command runs is stale even if its PID lives (reused)', async () => {
    await plant(`${process.pid}\n`, MAX_HOLD_MS + 1000);
    assert.equal(await withLockFile(lock, async () => 'ok'), 'ok');
  });

  test('concurrent takeovers of one stale lock: exactly one wins, and never two at once', async () => {
    for (let round = 0; round < 20; round++) {
      await plant(`${deadPid()}\n`, STALE);
      let inside = 0;
      let most = 0;
      const work = async () => {
        inside++;
        most = Math.max(most, inside);
        await new Promise((resolve) => setTimeout(resolve, 5));
        inside--;
      };
      const results = await Promise.allSettled(
        Array.from({ length: 4 }, () => withLockFile(lock, work)),
      );
      assert.equal(most, 1, `round ${round}: two holders at once`);
      assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1, `round ${round}`);
      for (const r of results) {
        if (r.status === 'rejected') assert.ok(r.reason instanceof LockedError, String(r.reason));
      }
      assert.deepEqual(await readdir(dir), [], `round ${round}: nothing left`);
    }
  });

  test('a process that judged the lock stale before another took it over backs off', async () => {
    await plant(`${deadPid()}\n`, STALE);
    await withLockFile(lock, async () => {
      // As if it had seen the dead PID a moment ago, and got the guard only now.
      await assert.rejects(takeOver(lock, 'late\n'), LockedError);
      assert.match(await readFile(lock, 'utf8'), new RegExp(`^${process.pid} `));
    });
    assert.deepEqual(await readdir(dir), []);
  });

  test('a takeover guard left by a crash is cleared; a live one refuses', async () => {
    const guard = `${lock}.takeover`;
    await plant(`${deadPid()}\n`, STALE);
    await writeFile(guard, `${process.pid}\n`); // a takeover in progress
    await assert.rejects(
      withLockFile(lock, async () => undefined),
      LockedError,
    );
    await writeFile(guard, `${deadPid()}\n`);
    const old = new Date(Date.now() - STALE);
    await utimes(guard, old, old);
    assert.equal(await withLockFile(lock, async () => 'ok'), 'ok');
    assert.deepEqual(await readdir(dir), []);
  });

  test('releasing leaves alone a lock that is no longer ours', async () => {
    await withLockFile(lock, async () => {
      await writeFile(lock, '4242 someone-else\n');
    });
    assert.equal(await readFile(lock, 'utf8'), '4242 someone-else\n');
  });
});
