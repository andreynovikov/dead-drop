import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';
import {
  DROPS_DIR,
  INSTANCE_FILE,
  InstanceError,
  loadOrCreateInstance,
} from '../../../server/domain/instance.ts';
import { base64urlDecode, base64urlEncode } from '../../../shared/encoding.ts';
import { TestClock } from '../../helpers/clock.ts';
import { captureLogger } from '../../helpers/fixtures.ts';

describe('instance.json', () => {
  let root: string;
  let dataDir: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'dead-drop-instance-'));
    dataDir = join(root, 'data');
  });
  afterEach(() => rm(root, { recursive: true, force: true }));

  const load = (kdfIterations = 600_000) => {
    const { logger, lines } = captureLogger();
    const promise = loadOrCreateInstance(dataDir, {
      kdfIterations,
      clock: new TestClock(),
      logger,
    });
    return { promise, lines };
  };

  const rejectsWith = (pattern: RegExp) => (err: unknown) =>
    err instanceof InstanceError && pattern.test(err.message);

  test('is created on first start: private, random, and never logged', async () => {
    const { promise, lines } = load();
    const instance = await promise;
    assert.equal(instance.formatVersion, 1);
    assert.equal(instance.kdfIterations, 600_000);
    assert.equal(base64urlDecode(instance.kdfSalt).length, 16);
    assert.equal(instance.serverSecret.length, 32);
    assert.equal(instance.createdAt, new TestClock().now());

    const file = join(dataDir, INSTANCE_FILE);
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    assert.equal((await stat(dataDir)).mode & 0o777, 0o700);
    const onDisk = JSON.parse(await readFile(file, 'utf8'));
    assert.equal(onDisk.serverSecret, base64urlEncode(instance.serverSecret));
    assert.deepEqual(
      lines.map((l) => l.event),
      ['instance.created'],
    );
    assert.doesNotMatch(JSON.stringify(lines), new RegExp(onDisk.serverSecret));
  });

  test('is reused on later starts', async () => {
    const first = await load().promise;
    const second = await load().promise;
    assert.deepEqual(second, first);
  });

  test('keeps its iteration count when the config changes, with a warning', async () => {
    await load(600_000).promise;
    const { promise, lines } = load(900_000);
    assert.equal((await promise).kdfIterations, 600_000);
    const [line] = lines;
    assert.equal(line?.level, 'warn');
    assert.equal(line?.event, 'instance.kdf_iterations_fixed');
    assert.equal(line?.configured, 900_000);
    assert.equal(line?.used, 600_000);
  });

  test('refuses to mint a new identity when drops already exist', async () => {
    await mkdir(join(dataDir, DROPS_DIR, 'a'.repeat(64)), { recursive: true });
    await assert.rejects(load().promise, rejectsWith(/missing but .* holds data/));
  });

  test('an empty drops directory is fine', async () => {
    await mkdir(join(dataDir, DROPS_DIR), { recursive: true });
    await load().promise;
  });

  const corrupt: [string, string, RegExp][] = [
    ['invalid JSON', '{', /not valid JSON/],
    ['not an object', '42', /not an object/],
    ['unknown format', JSON.stringify({ formatVersion: 2 }), /format version 2 is not supported/],
    [
      'short secret',
      JSON.stringify({ formatVersion: 1, kdfSalt: 'AAAAAAAAAAAAAAAAAAAAAA', serverSecret: 'AAAA' }),
      /serverSecret/,
    ],
  ];
  for (const [name, content, pattern] of corrupt) {
    test(`refuses to start on a corrupt file (${name})`, async () => {
      await mkdir(dataDir, { recursive: true });
      await writeFile(join(dataDir, INSTANCE_FILE), content);
      await assert.rejects(load().promise, rejectsWith(pattern));
      // The broken file is left for the operator to inspect, never overwritten.
      assert.equal(await readFile(join(dataDir, INSTANCE_FILE), 'utf8'), content);
    });
  }

  test('rejects out-of-range iterations and bad timestamps', async () => {
    await load().promise;
    const file = join(dataDir, INSTANCE_FILE);
    const good = JSON.parse(await readFile(file, 'utf8'));
    for (const [field, value, pattern] of [
      ['kdfIterations', 1000, /kdfIterations/],
      ['kdfSalt', 'AAAA', /kdfSalt/],
      ['kdfSalt', `${good.kdfSalt.slice(0, -1)}!`, /kdfSalt/],
      ['createdAt', 'yesterday', /createdAt/],
    ] as const) {
      await writeFile(file, JSON.stringify({ ...good, [field]: value }));
      await assert.rejects(load().promise, rejectsWith(pattern), field);
    }
  });
});
