import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { KEY_USAGE_FILE, KeyUsage, readKeyUsageStats } from '../../../server/domain/key-usage.ts';
import { TestClock } from '../../helpers/clock.ts';
import { captureLogger } from '../../helpers/fixtures.ts';

const HOUR = 3_600_000;
const MiB = 1024 ** 2;
const NONE = { totalBytes: 0, dailyBytes: 0, lastUsedDay: null };

describe('KeyUsage', () => {
  let dir: string;
  let clock: TestClock;
  let log: ReturnType<typeof captureLogger>;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'dead-drop-usage-'));
    clock = new TestClock(); // 2026-12-07 12:00 UTC
    log = captureLogger();
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  const load = () => KeyUsage.load(dir, { clock, logger: log.logger });
  /** A key's figures as `keys list` reads them: flushed, then read back from the file. */
  const statsOf = async (usage: KeyUsage, keyId: string) => {
    await usage.flush();
    return (await readKeyUsageStats(dir, clock.now())).get(keyId) ?? NONE;
  };

  test('counts bytes per key over a rolling 24 h window of hourly buckets', async () => {
    const usage = await load();
    usage.add('k1', 10 * MiB);
    clock.advance(30 * 60_000);
    usage.add('k1', 5 * MiB); // same hour (12:00–13:00)
    usage.add('k2', 1);
    assert.equal(usage.dailyBytes('k1'), 15 * MiB);
    assert.equal(usage.dailyBytes('k2'), 1);
    assert.equal(usage.dailyBytes('unknown'), 0);

    clock.advance(23 * HOUR); // 11:30 next day: the 12:00 bucket is still inside
    usage.add('k1', 1 * MiB);
    assert.equal(usage.dailyBytes('k1'), 16 * MiB);
    clock.advance(30 * 60_000); // 12:00 next day: the 12:00 bucket rolls off
    assert.equal(usage.dailyBytes('k1'), 1 * MiB);
    assert.deepEqual(await statsOf(usage, 'k1'), {
      totalBytes: 16 * MiB,
      dailyBytes: 1 * MiB,
      lastUsedDay: '2026-12-08',
    });
    assert.deepEqual(await statsOf(usage, 'nobody'), NONE);
  });

  test('ignores zero, negative and fractional amounts', async () => {
    const usage = await load();
    for (const bytes of [0, -5, 1.5, Number.NaN]) usage.add('k1', bytes);
    assert.equal(usage.dailyBytes('k1'), 0);
    await usage.flush();
    assert.deepEqual(await readdir(dir), [], 'nothing to write');
  });

  test('survives a restart via key-usage.json (0600), keeping only the last 24 h of buckets', async () => {
    const usage = await load();
    usage.add('k1', 100);
    clock.advance(25 * HOUR);
    usage.add('k1', 7);
    await usage.flush();

    const path = join(dir, KEY_USAGE_FILE);
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    const json = JSON.parse(await readFile(path, 'utf8'));
    assert.deepEqual(json, {
      version: 1,
      keys: {
        k1: {
          totalBytes: 107,
          hourly24h: [[Date.UTC(2026, 11, 8, 13), 7]],
          lastUsedDay: '2026-12-08',
        },
      },
    });

    const reloaded = await load();
    assert.equal(reloaded.dailyBytes('k1'), 7);
    assert.deepEqual(
      await readKeyUsageStats(dir, clock.now()),
      new Map([['k1', { totalBytes: 107, dailyBytes: 7, lastUsedDay: '2026-12-08' }]]),
    );
  });

  test('flushes only when something changed, and never two writes at once', async () => {
    const usage = await load();
    usage.add('k1', 1);
    await Promise.all([usage.flush(), usage.flush(), usage.flush()]);
    const first = await stat(join(dir, KEY_USAGE_FILE));
    await usage.flush();
    assert.equal((await stat(join(dir, KEY_USAGE_FILE))).mtimeMs, first.mtimeMs);
    assert.deepEqual(await readdir(dir), [KEY_USAGE_FILE]);
  });

  for (const [name, content] of [
    ['invalid JSON', '{'],
    ['the wrong shape', JSON.stringify({ version: 1, keys: { k1: { totalBytes: -1 } } })],
    [
      'a bad key ID',
      JSON.stringify({
        version: 1,
        keys: { '../x': { totalBytes: 1, hourly24h: [], lastUsedDay: null } },
      }),
    ],
  ] as const) {
    test(`a file with ${name} is reported and replaced, not fatal`, async () => {
      await writeFile(join(dir, KEY_USAGE_FILE), content);
      const usage = await load();
      assert.equal(log.lines.at(-1)?.event, 'key_usage.invalid');
      assert.equal(usage.dailyBytes('k1'), 0);
      assert.deepEqual(await readKeyUsageStats(dir, clock.now()), new Map());
      usage.add('k1', 3);
      await usage.flush();
      assert.equal((await load()).dailyBytes('k1'), 3);
    });
  }
});
