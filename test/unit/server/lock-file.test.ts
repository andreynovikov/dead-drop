import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { LockedError, withLockFile } from '../../../server/lib/lock-file.ts';

describe('withLockFile', () => {
  let dir: string;
  let lock: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'dead-drop-lock-'));
    lock = join(dir, 'keys.json.lock');
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  test('holds the lock (with our PID) while running, then releases it', async () => {
    const result = await withLockFile(lock, async () => {
      assert.equal((await readFile(lock, 'utf8')).trim(), String(process.pid));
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
    await writeFile(lock, `${process.pid}\n`);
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

  test('takes over the lock of a process that died', async () => {
    const dead = spawnSync(process.execPath, ['-e', '']).pid;
    await writeFile(lock, `${dead}\n`);
    assert.equal(await withLockFile(lock, async () => 'ok'), 'ok');
  });

  test('an empty lock is respected while fresh, taken over once stale', async () => {
    await writeFile(lock, '');
    await assert.rejects(
      withLockFile(lock, async () => undefined),
      LockedError,
    );
    const old = new Date(Date.now() - 60_000);
    await utimes(lock, old, old);
    assert.equal(await withLockFile(lock, async () => 'ok'), 'ok');
  });
});
