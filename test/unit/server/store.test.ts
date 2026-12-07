import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { DROPS_DIR } from '../../../server/domain/instance.ts';
import type { FileRecord } from '../../../server/domain/records.ts';
import { Store } from '../../../server/domain/store.ts';
import { cipherSize } from '../../../shared/layout.ts';
import { TestClock } from '../../helpers/clock.ts';
import {
  captureLogger,
  newDropKey,
  newFileId,
  sampleRecord,
  writeDropFile,
} from '../../helpers/fixtures.ts';

const GRACE = 5 * 60_000;
const HOUR = 3_600_000;

describe('Store', () => {
  let dataDir: string;
  let clock: TestClock;

  beforeEach(async () => {
    dataDir = await mkdtemp(join(tmpdir(), 'dead-drop-store-'));
    clock = new TestClock();
  });
  afterEach(() => rm(dataDir, { recursive: true, force: true }));

  const open = async () => {
    const { logger, lines } = captureLogger();
    const opened = await Store.open(dataDir, { clock, logger, burnGraceMs: GRACE });
    return { ...opened, lines };
  };
  const ls = async (dropKey: string) => (await readdir(join(dataDir, DROPS_DIR, dropKey))).sort();

  test('starts empty and creates drops/', async () => {
    const { store, report } = await open();
    assert.equal(report.files, 0);
    assert.deepEqual(store.totals(), { files: 0, bytes: 0, cipherBytes: 0 });
    assert.deepEqual(await readdir(join(dataDir, DROPS_DIR)), []);
  });

  test('rebuild keeps intact files and repairs every kind of crash debris', async () => {
    const now = clock.now();
    const drop = newDropKey();
    const rec = (overrides: Partial<FileRecord> = {}) => sampleRecord(now - HOUR, overrides);

    const intact = rec({ size: 0 });
    const big = rec({ size: 5 * 1024 * 1024, burn: true, keyId: 'k2' }); // two chunks
    const claimedRecently = rec({ burn: true, claimedAt: now - GRACE + 1000 });
    const claimedLongAgo = rec({ burn: true, claimedAt: now - GRACE });
    const expired = rec({ expiresAt: now });
    const wrongSize = rec();
    const noBin = rec();
    const corruptJson = rec();
    const invalidField = rec();
    const idMismatch = rec();
    const orphanBin = newFileId();
    const partial = newFileId();

    for (const r of [intact, big, claimedRecently, claimedLongAgo, expired]) {
      await writeDropFile(dataDir, drop, r);
    }
    await writeDropFile(dataDir, drop, wrongSize, { binBytes: cipherSize(wrongSize.size) - 1 });
    await writeDropFile(dataDir, drop, noBin, { binBytes: null });
    await writeDropFile(dataDir, drop, corruptJson, { rawJson: '{"v":1,' });
    await writeDropFile(dataDir, drop, invalidField, {
      rawJson: JSON.stringify({ ...invalidField, keyId: '../x' }),
    });
    await writeDropFile(dataDir, drop, idMismatch, {
      rawJson: JSON.stringify({ ...idMismatch, id: newFileId() }),
    });
    const { dir } = await writeDropFile(dataDir, drop, rec());
    await writeFile(join(dir, `${orphanBin}.bin`), Buffer.alloc(10));
    await writeFile(join(dir, `${partial}.part`), Buffer.alloc(10));
    await writeFile(join(dir, `${intact.id}.json.tmp-0a1b2c`), '{');
    await writeFile(join(dir, 'notes.txt'), 'left alone');

    // A drop with only an abandoned upload disappears completely.
    const abandoned = newDropKey();
    await mkdir(join(dataDir, DROPS_DIR, abandoned));
    await writeFile(join(dataDir, DROPS_DIR, abandoned, `${newFileId()}.part`), 'x');
    // Things that aren't drops are left alone.
    await mkdir(join(dataDir, DROPS_DIR, 'lost+found'));
    await writeFile(join(dataDir, DROPS_DIR, 'README'), 'hi');

    const { store, report, lines } = await open();

    assert.deepEqual(report.removed, {
      partial: 2,
      temp: 1,
      orphanBin: 1,
      orphanRecord: 1,
      corrupt: 3,
      sizeMismatch: 1,
      expired: 1,
      burned: 1,
      emptyDrop: 1,
    });
    assert.equal(report.ignored, 3);
    assert.equal(report.drops, 1);
    assert.equal(report.files, 4);

    const kept = store.listFiles(drop).map((f) => f.id);
    assert.equal(kept.length, 4);
    for (const r of [intact, big, claimedRecently]) assert.ok(kept.includes(r.id));

    const remaining = await ls(drop);
    const expected = kept.flatMap((id) => [`${id}.bin`, `${id}.json`]).concat('notes.txt');
    assert.deepEqual(remaining, expected.sort());
    assert.deepEqual(
      (await readdir(join(dataDir, DROPS_DIR))).sort(),
      [drop, 'README', 'lost+found'].sort(),
    );

    assert.equal(store.listFiles(drop).find((f) => f.id === claimedRecently.id)?.claimed, true);

    const rebuilt = lines.find((l) => l.event === 'store.rebuilt');
    assert.equal(rebuilt?.files, 4);
    assert.equal(rebuilt?.corrupt, 3);
    assert.doesNotMatch(JSON.stringify(lines), new RegExp(drop));
  });

  test('rebuild is idempotent', async () => {
    const drop = newDropKey();
    await writeDropFile(dataDir, drop, sampleRecord(clock.now()));
    const first = await open();
    const second = await open();
    assert.deepEqual(second.report, first.report);
    assert.deepEqual(Object.values(second.report.removed), Array(9).fill(0));
  });

  test('listing, usage and totals', async () => {
    const now = clock.now();
    const a = newDropKey();
    const b = newDropKey();
    const later = sampleRecord(now, { size: 300, keyId: 'k1' });
    const earlier = sampleRecord(now - 1000, { size: 200, keyId: 'k2', expiresAt: now + HOUR });
    const other = sampleRecord(now, { size: 5, keyId: 'k1' });
    await writeDropFile(dataDir, a, later);
    await writeDropFile(dataDir, a, earlier);
    await writeDropFile(dataDir, b, other);
    const { store } = await open();

    assert.deepEqual(
      store.listFiles(a).map((f) => f.id),
      [earlier.id, later.id],
    );
    assert.deepEqual(store.listFiles(a)[0], {
      id: earlier.id,
      size: 200,
      fileSalt: earlier.fileSalt,
      meta: earlier.meta,
      burn: false,
      createdAt: earlier.createdAt,
      expiresAt: earlier.expiresAt,
      claimed: false,
    });
    assert.deepEqual(store.usage(a), { files: 2, bytes: 500 });
    assert.deepEqual(store.usage(newDropKey()), { files: 0, bytes: 0 });
    assert.deepEqual(store.keyQuotaUsage('k1'), { files: 2, bytes: 305 });
    assert.deepEqual(store.totals(), {
      files: 3,
      bytes: 505,
      cipherBytes: cipherSize(300) + cipherSize(200) + cipherSize(5),
    });

    // Expired files vanish from listings at once, but count against quotas until swept.
    clock.advance(HOUR);
    assert.deepEqual(
      store.listFiles(a).map((f) => f.id),
      [later.id],
    );
    assert.deepEqual(store.usage(a), { files: 1, bytes: 300 });
    assert.deepEqual(store.dropQuotaUsage(a), { files: 2, bytes: 500 });

    assert.equal(store.removeRecord(a, earlier.id)?.id, earlier.id);
    assert.equal(store.removeRecord(a, earlier.id), undefined);
    assert.deepEqual(store.dropQuotaUsage(a), { files: 1, bytes: 300 });
    assert.deepEqual(store.keyQuotaUsage('k2'), { files: 0, bytes: 0 });
    store.removeRecord(a, later.id);
    assert.equal(store.getRecord(a, later.id), undefined);
    assert.deepEqual(store.totals(), { files: 1, bytes: 5, cipherBytes: cipherSize(5) });
  });

  test('addRecord refuses duplicate IDs', async () => {
    const { store } = await open();
    const drop = newDropKey();
    const record = sampleRecord(clock.now());
    store.addRecord(drop, record);
    assert.throws(() => store.addRecord(drop, record), /duplicate/);
    assert.equal(store.totals().files, 1);
  });
});
