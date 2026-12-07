import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { ApiError } from '../../../server/domain/errors.ts';
import { KeyStore } from '../../../server/domain/key-store.ts';
import {
  addKey,
  EMPTY_KEYS_FILE,
  type KeysFile,
  revokeKey,
  serializeKeysFile,
} from '../../../server/domain/keys.ts';
import type { ErrorCode } from '../../../shared/contract.ts';
import { TestClock } from '../../helpers/clock.ts';
import { captureLogger } from '../../helpers/fixtures.ts';

const HOUR = 3_600_000;
const apiError = (code: ErrorCode) => (err: unknown) =>
  err instanceof ApiError && err.code === code;

describe('KeyStore', () => {
  let dir: string;
  let path: string;
  let clock: TestClock;
  let log: ReturnType<typeof captureLogger>;
  let purged: string[][];
  let store: KeyStore;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'dead-drop-keys-'));
    path = join(dir, 'keys.json');
    clock = new TestClock();
    log = captureLogger();
    purged = [];
    store = new KeyStore(path, {
      clock,
      logger: log.logger,
      onPurge: async (ids) => {
        purged.push([...ids]);
      },
    });
  });
  afterEach(async () => {
    store.stop();
    await rm(dir, { recursive: true, force: true });
  });

  const write = (file: KeysFile | string) =>
    writeFile(path, typeof file === 'string' ? file : serializeKeysFile(file));
  const events = () => log.lines.map((l) => l.event);

  test('no keys.json: uploads disabled for everyone', async () => {
    await store.reload();
    assert.equal(store.uploadsEnabled, false);
    assert.throws(() => store.authorize(undefined), apiError('UPLOADS_DISABLED'));
    assert.throws(() => store.authorize(`ddk_${'A'.repeat(43)}`), apiError('UPLOADS_DISABLED'));
  });

  test('authorizes a valid key and explains every failure', async () => {
    const alice = addKey(EMPTY_KEYS_FILE, { label: 'alice' }, clock.now());
    await write(alice.file);
    await store.reload();
    assert.equal(store.uploadsEnabled, true);
    assert.equal(store.authorize(alice.key).id, alice.record.id);
    assert.equal(store.get(alice.record.id)?.label, 'alice');

    assert.throws(() => store.authorize(undefined), apiError('KEY_REQUIRED'));
    assert.throws(() => store.authorize(''), apiError('KEY_REQUIRED'));
    for (const bad of [
      `ddk_${'A'.repeat(43)}`, // well-formed, unknown
      alice.key.slice(0, -1), // truncated
      ` ${alice.key}`,
      alice.key.toUpperCase(),
      [alice.key, alice.key],
      'x'.repeat(10_000),
    ]) {
      assert.throws(() => store.authorize(bad), apiError('KEY_INVALID'));
    }
  });

  test('revoked keys look exactly like unknown ones', async () => {
    let file = addKey(EMPTY_KEYS_FILE, { label: 'alice' }, clock.now()).file;
    const bob = addKey(file, { label: 'bob' }, clock.now());
    file = revokeKey(bob.file, 'bob', { purge: false }, clock.now()).file;
    await write(file);
    await store.reload();
    const revoked = captureError(() => store.authorize(bob.key));
    const unknown = captureError(() => store.authorize(`ddk_${'A'.repeat(43)}`));
    assert.equal(revoked.code, 'KEY_INVALID');
    assert.deepEqual([revoked.code, revoked.message], [unknown.code, unknown.message]);
  });

  test('expiry follows the clock; with only expired keys uploads are disabled', async () => {
    const carol = addKey(
      EMPTY_KEYS_FILE,
      { label: 'carol', expiresAt: clock.now() + HOUR },
      clock.now(),
    );
    await write(carol.file);
    await store.reload();
    assert.equal(store.authorize(carol.key).label, 'carol');
    clock.advance(HOUR);
    assert.equal(store.uploadsEnabled, false);
    assert.throws(() => store.authorize(carol.key), apiError('UPLOADS_DISABLED'));

    const dave = addKey(carol.file, { label: 'dave' }, clock.now());
    await write(dave.file);
    await store.reload();
    assert.throws(() => store.authorize(carol.key), apiError('KEY_EXPIRED'));
    assert.equal(store.authorize(dave.key).label, 'dave');
  });

  test('a broken file keeps the last good key set, and is reported once', async () => {
    const alice = addKey(EMPTY_KEYS_FILE, { label: 'alice' }, clock.now());
    await write(alice.file);
    await store.reload();

    await write('{"version":1,"keys":[{"label":"alice",');
    await store.reload();
    await store.reload();
    assert.equal(store.authorize(alice.key).label, 'alice');
    const invalid = log.lines.filter((l) => l.event === 'keys.invalid');
    assert.equal(invalid.length, 1);
    assert.equal(invalid[0]?.reason, 'not valid JSON');
    assert.equal(invalid[0]?.keptKeys, 1);

    await write({ version: 1, keys: [{ ...alice.record, sha256: 'nope' }] } as unknown as KeysFile);
    await store.reload();
    assert.match(String(log.lines.at(-1)?.reason), /keys\[0\]\.sha256/);
    assert.equal(store.authorize(alice.key).label, 'alice');

    const bob = addKey(alice.file, { label: 'bob' }, clock.now());
    await write(bob.file);
    await store.reload();
    assert.equal(store.authorize(bob.key).label, 'bob');
    assert.ok(!log.lines.some((l) => JSON.stringify(l).includes(alice.record.sha256)));
  });

  test('deleting keys.json removes every key', async () => {
    const alice = addKey(EMPTY_KEYS_FILE, { label: 'alice' }, clock.now());
    await write(alice.file);
    await store.reload();
    await rm(path);
    await store.reload();
    assert.equal(store.uploadsEnabled, false);
  });

  test('purges are requested on load, once per change of the file', async () => {
    let file = addKey(EMPTY_KEYS_FILE, { label: 'alice' }, clock.now()).file;
    file = addKey(file, { label: 'bob' }, clock.now()).file;
    file = revokeKey(file, 'alice', { purge: true }, clock.now()).file;
    await write(file);
    await store.reload();
    await store.reload();
    assert.deepEqual(purged, [[file.keys[0]?.id]]);
  });

  test('a failing purge is logged, not thrown', async () => {
    const failing = new KeyStore(path, {
      clock,
      logger: log.logger,
      onPurge: async () => {
        throw Object.assign(new Error('disk on fire'), { code: 'EIO' });
      },
    });
    let file = addKey(EMPTY_KEYS_FILE, { label: 'alice' }, clock.now()).file;
    file = revokeKey(file, 'alice', { purge: true }, clock.now()).file;
    await write(file);
    await failing.reload();
    assert.equal(log.lines.at(-1)?.event, 'keys.purge_failed');
    assert.equal(log.lines.at(-1)?.error, 'EIO');
  });

  test('polling picks up changes until stopped', async () => {
    await store.reload();
    store.start(10);
    const alice = addKey(EMPTY_KEYS_FILE, { label: 'alice' }, clock.now());
    await write(alice.file);
    await waitFor(() => store.uploadsEnabled);
    store.stop();
    await write(revokeKey(alice.file, 'alice', { purge: false }, clock.now()).file);
    await sleep(50);
    assert.equal(store.uploadsEnabled, true, 'no reload after stop()');
    assert.deepEqual(events().filter((e) => e === 'keys.loaded').length, 2);
  });

  test('concurrent reloads see the latest file', async () => {
    const alice = addKey(EMPTY_KEYS_FILE, { label: 'alice' }, clock.now());
    await write(alice.file);
    const first = store.reload();
    await write(revokeKey(alice.file, 'alice', { purge: false }, clock.now()).file);
    await Promise.all([first, store.reload()]);
    assert.equal(store.uploadsEnabled, false);
  });
});

function captureError(fn: () => unknown): ApiError {
  try {
    fn();
  } catch (err) {
    if (err instanceof ApiError) return err;
    throw err;
  }
  throw new Error('expected an ApiError');
}

async function waitFor(condition: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for condition');
    await sleep(5);
  }
}
