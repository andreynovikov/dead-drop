import assert from 'node:assert/strict';
import {
  type FileHandle,
  mkdir,
  mkdtemp,
  open as openFile,
  readdir,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import { devNull, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { DROPS_DIR } from '../../../server/domain/instance.ts';
import {
  type FileRecord,
  type IndexedFile,
  MIN_FILE_CHARGE as K,
} from '../../../server/domain/records.ts';
import { Store, scanKeyUsage } from '../../../server/domain/store.ts';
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
    assert.deepEqual(store.totals(), { files: 0, bytes: 0 });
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
      purged: 0,
      emptyDrop: 1,
    });
    assert.equal(report.ignored, 3);
    assert.equal(report.drops, 1);
    assert.equal(report.files, 4);

    const kept = (await store.listFiles(drop)).map((f) => f.id);
    assert.equal(kept.length, 4);
    for (const r of [intact, big, claimedRecently]) assert.ok(kept.includes(r.id));

    const remaining = await ls(drop);
    const expected = kept.flatMap((id) => [`${id}.bin`, `${id}.json`]).concat('notes.txt');
    assert.deepEqual(remaining, expected.sort());
    assert.deepEqual(
      (await readdir(join(dataDir, DROPS_DIR))).sort(),
      [drop, 'README', 'lost+found'].sort(),
    );

    assert.equal(
      (await store.listFiles(drop)).find((f) => f.id === claimedRecently.id)?.claimed,
      true,
    );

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
    assert.deepEqual(Object.values(second.report.removed), Array(10).fill(0));
  });

  test('the index keeps no meta: a listing reads it from the records on disk', async () => {
    const drop = newDropKey();
    const now = clock.now();
    const [first, second, added] = [now - 2, now - 1, now].map((t) => sampleRecord(t));
    for (const r of [first, second, added]) await writeDropFile(dataDir, drop, r as FileRecord);
    const { store } = await open();
    store.removeRecord(drop, added?.id ?? '');
    store.addRecord(drop, added as FileRecord); // as a published upload is added
    for (const r of [first, second, added]) {
      assert.equal('meta' in (store.getRecord(drop, r?.id ?? '') ?? {}), false);
    }
    assert.deepEqual(
      (await store.listFiles(drop)).map((f) => f.meta),
      [first, second, added].map((r) => r?.meta),
    );
    // A record deleted while the listing runs (a delete racing it) is left out, not an error.
    await rm(store.paths(drop, second?.id ?? '').record);
    assert.deepEqual(
      (await store.listFiles(drop)).map((f) => f.id),
      [first?.id, added?.id],
    );
  });

  test('rebuild scans many drops at once and loses none of them', async () => {
    const drops = Array.from({ length: 40 }, () => newDropKey());
    for (const [i, drop] of drops.entries()) {
      await writeDropFile(dataDir, drop, sampleRecord(clock.now(), { size: i }));
      await writeFile(join(dataDir, DROPS_DIR, drop, `${newFileId()}.part`), 'x');
    }
    const { store, report } = await open();
    assert.deepEqual([report.drops, report.files, report.removed.partial], [40, 40, 40]);
    assert.equal(store.totals().bytes, 40 * K); // each counts as at least MIN_FILE_CHARGE
  });

  test('listing, usage and totals', async () => {
    const now = clock.now();
    const a = newDropKey();
    const b = newDropKey();
    const later = sampleRecord(now, { size: 10_000, keyId: 'k1' });
    const earlier = sampleRecord(now - 1000, { size: 200, keyId: 'k2', expiresAt: now + HOUR });
    const other = sampleRecord(now, { size: 5, keyId: 'k1' });
    await writeDropFile(dataDir, a, later);
    await writeDropFile(dataDir, a, earlier);
    await writeDropFile(dataDir, b, other);
    const { store } = await open();

    assert.deepEqual(
      (await store.listFiles(a)).map((f) => f.id),
      [earlier.id, later.id],
    );
    assert.deepEqual((await store.listFiles(a))[0], {
      id: earlier.id,
      size: 200,
      fileSalt: earlier.fileSalt,
      meta: earlier.meta,
      burn: false,
      createdAt: earlier.createdAt,
      expiresAt: earlier.expiresAt,
      claimed: false,
    });
    // What the page shows counts plaintext; the quotas count each file as at least K (review M2).
    assert.deepEqual(store.usage(a), { files: 2, bytes: 10_200 });
    assert.deepEqual(store.usage(newDropKey()), { files: 0, bytes: 0 });
    assert.deepEqual(store.keyQuotaUsage('k1'), { files: 2, bytes: 10_000 + K });
    assert.deepEqual(store.totals(), { files: 3, bytes: 10_000 + 2 * K });

    // Expired files vanish from listings at once, but count against quotas until swept.
    clock.advance(HOUR);
    assert.deepEqual(
      (await store.listFiles(a)).map((f) => f.id),
      [later.id],
    );
    assert.deepEqual(store.usage(a), { files: 1, bytes: 10_000 });
    assert.deepEqual(store.dropQuotaUsage(a), { files: 2, bytes: 10_000 + K });

    assert.equal(store.removeRecord(a, earlier.id)?.id, earlier.id);
    assert.equal(store.removeRecord(a, earlier.id), undefined);
    assert.deepEqual(store.dropQuotaUsage(a), { files: 1, bytes: 10_000 });
    assert.deepEqual(store.keyQuotaUsage('k2'), { files: 0, bytes: 0 });
    store.removeRecord(a, later.id);
    assert.equal(store.getRecord(a, later.id), undefined);
    assert.deepEqual(store.totals(), { files: 1, bytes: K });
  });

  test('deleteFile removes record and ciphertext, and updates every counter', async () => {
    const drop = newDropKey();
    const kept = sampleRecord(clock.now(), { size: 10 });
    const gone = sampleRecord(clock.now(), { size: 20 });
    await writeDropFile(dataDir, drop, kept);
    await writeDropFile(dataDir, drop, gone);
    const { store } = await open();
    assert.equal((await store.deleteFile(drop, gone.id))?.id, gone.id);
    assert.equal(await store.deleteFile(drop, gone.id), undefined);
    assert.deepEqual(await ls(drop), [`${kept.id}.bin`, `${kept.id}.json`].sort());
    assert.deepEqual(store.totals(), { files: 1, bytes: K });
    assert.deepEqual(store.keyQuotaUsage('k1'), { files: 1, bytes: K });
  });

  test('deleteFile syncs the folder once both files are gone (review I3)', async () => {
    const drop = newDropKey();
    const gone = sampleRecord(clock.now(), { size: 20 });
    await writeDropFile(dataDir, drop, gone);
    const { store } = await open();
    const folder = join(dataDir, DROPS_DIR, drop);
    const handle = await openFile(devNull, 'r');
    const proto = Object.getPrototypeOf(handle) as { sync: FileHandle['sync'] };
    await handle.close();
    const sync = proto.sync;
    // What the folder held at each fsync of a folder.
    const seen: string[][] = [];
    proto.sync = async function (this: FileHandle) {
      if ((await this.stat()).isDirectory()) seen.push(await readdir(folder));
      return sync.call(this);
    };
    try {
      await store.deleteFile(drop, gone.id);
    } finally {
      proto.sync = sync;
    }
    assert.deepEqual(seen, [[]]);
  });

  test('deleteFile doesn’t mind a folder the sweeper removed first', async () => {
    const drop = newDropKey();
    const gone = sampleRecord(clock.now(), { size: 20 });
    await writeDropFile(dataDir, drop, gone);
    const { store } = await open();
    await rm(join(dataDir, DROPS_DIR, drop), { recursive: true });
    assert.equal((await store.deleteFile(drop, gone.id))?.id, gone.id);
  });

  test('rebuild deletes the files of purged keys instead of indexing them', async () => {
    const [a, b] = [newDropKey(), newDropKey()];
    const doomed = sampleRecord(clock.now(), { keyId: 'bad', size: 1 });
    const other = sampleRecord(clock.now(), { keyId: 'good', size: 4 });
    await writeDropFile(dataDir, a, doomed);
    await writeDropFile(dataDir, b, other);
    const { logger } = captureLogger();
    const { store, report } = await Store.open(dataDir, {
      clock,
      logger,
      burnGraceMs: GRACE,
      purgedKey: (keyId) => keyId === 'bad',
    });
    assert.equal(report.removed.purged, 1);
    assert.equal(report.removed.emptyDrop, 1);
    assert.deepEqual(store.filesOfKey('bad'), []);
    assert.deepEqual(store.totals(), { files: 1, bytes: K });
    assert.deepEqual(await readdir(join(dataDir, DROPS_DIR)), [b]);
  });

  test("purgeKey deletes that key's files in every drop, and nobody else's", async () => {
    const [a, b] = [newDropKey(), newDropKey()];
    const doomed = [
      sampleRecord(clock.now(), { keyId: 'bad', size: 1 }),
      sampleRecord(clock.now(), { keyId: 'bad', size: 2 }),
    ];
    const other = sampleRecord(clock.now(), { keyId: 'good', size: 4 });
    await writeDropFile(dataDir, a, doomed[0] as FileRecord);
    await writeDropFile(dataDir, b, doomed[1] as FileRecord);
    await writeDropFile(dataDir, b, other);
    const { store } = await open();
    assert.equal(store.filesOfKey('bad').length, 2);

    assert.deepEqual(await store.purgeKey('bad'), { files: 2, bytes: 3 });
    assert.deepEqual(await store.purgeKey('bad'), { files: 0, bytes: 0 });
    assert.deepEqual(store.filesOfKey('bad'), []);
    assert.deepEqual(await ls(a), []);
    assert.deepEqual(await ls(b), [`${other.id}.bin`, `${other.id}.json`].sort());
    assert.deepEqual(
      (await store.listFiles(b)).map((f) => f.id),
      [other.id],
    );
    assert.deepEqual(store.totals(), { files: 1, bytes: K });
  });

  test('purgeKey scans nothing for a key with no file left, yet finds one published later', async () => {
    const drop = newDropKey();
    const kept = sampleRecord(clock.now(), { keyId: 'good', size: 4 });
    await writeDropFile(dataDir, drop, kept);
    const { store } = await open();
    let scans = 0;
    const filesOfKey = store.filesOfKey.bind(store);
    store.filesOfKey = (keyId) => {
      scans++;
      return filesOfKey(keyId);
    };
    // Every sweep and keys.json load purges every key ever revoked with --purge (review L16).
    for (let i = 0; i < 100; i++) {
      assert.deepEqual(await store.purgeKey(`gone-${i}`), { files: 0, bytes: 0 });
    }
    assert.equal(scans, 0);

    // A complete that passed its key check before the purge publishes after it (review I3).
    const late = sampleRecord(clock.now(), { keyId: 'gone-7', size: 2 });
    await writeDropFile(dataDir, drop, late);
    store.addRecord(drop, late);
    assert.deepEqual(await store.purgeKey('gone-7'), { files: 1, bytes: 2 });
    assert.equal(scans, 1);
    assert.deepEqual(await ls(drop), [`${kept.id}.bin`, `${kept.id}.json`].sort());
    assert.deepEqual(store.totals(), { files: 1, bytes: K });
  });

  test('scanKeyUsage counts live files per key without touching anything', async () => {
    const drop = newDropKey();
    const now = clock.now();
    await writeDropFile(dataDir, drop, sampleRecord(now, { keyId: 'k1', size: 5 }));
    await writeDropFile(dataDir, drop, sampleRecord(now, { keyId: 'k1', size: 7 }), {
      binBytes: null,
    });
    await writeDropFile(dataDir, drop, sampleRecord(now, { keyId: 'k2', size: 1, expiresAt: now }));
    const corrupt = await writeDropFile(dataDir, drop, sampleRecord(now), { rawJson: '{' });
    await writeFile(join(corrupt.dir, `${newFileId()}.part`), 'x');
    const before = await ls(drop);

    const usage = await scanKeyUsage(dataDir, now);
    assert.deepEqual(usage, new Map([['k1', { files: 2, bytes: 12, quotaBytes: 2 * K }]]));
    assert.deepEqual(await ls(drop), before, 'read-only: debris is left for the server');
    assert.equal(await readFile(corrupt.json, 'utf8'), '{');
    assert.deepEqual(await scanKeyUsage(join(dataDir, 'missing'), now), new Map());
  });

  test('burn files: available until the grace after the claim runs out', async () => {
    const drop = newDropKey();
    const now = clock.now();
    const burn = sampleRecord(now, { burn: true });
    const keep = sampleRecord(now);
    await writeDropFile(dataDir, drop, burn);
    await writeDropFile(dataDir, drop, keep);
    const { store } = await open();

    const claimed = await store.claim(drop, burn.id, now);
    assert.equal(claimed?.claimedAt, now);
    const onDisk = JSON.parse(await readFile(store.paths(drop, burn.id).record, 'utf8'));
    assert.deepEqual(onDisk, { ...burn, claimedAt: now }, 'persisted, meta and all');
    assert.equal('meta' in (claimed ?? {}), false, 'the index still keeps no meta');
    clock.advance(1000);
    assert.equal((await store.claim(drop, burn.id, clock.now()))?.claimedAt, now, 'idempotent');
    assert.equal((await store.claim(drop, keep.id, clock.now()))?.claimedAt, null, 'keep: no-op');
    assert.equal(await store.claim(drop, newFileId(), clock.now()), undefined);

    const record = store.getRecord(drop, burn.id) as IndexedFile;
    assert.equal(store.isAvailable(record, now + GRACE - 1), true);
    assert.equal(store.isAvailable(record, now + GRACE), false);
    assert.deepEqual(
      new Map((await store.listFiles(drop)).map((f) => [f.id, f.claimed])),
      new Map([
        [burn.id, true],
        [keep.id, false],
      ]),
    );
    clock.advance(GRACE);
    assert.deepEqual(
      (await store.listFiles(drop)).map((f) => f.id),
      [keep.id],
    );
    assert.equal(store.totals().files, 2, 'still counted until swept');
  });

  test('a claim racing a delete never resurrects the record', async () => {
    const { store } = await open();
    for (let i = 0; i < 20; i++) {
      const drop = newDropKey();
      const record = sampleRecord(clock.now(), { burn: true });
      const { json, bin } = await writeDropFile(dataDir, drop, record);
      store.addRecord(drop, record);
      const [claimed, deleted] = await Promise.all([
        store.claim(drop, record.id, clock.now()),
        store.deleteFile(drop, record.id),
      ]);
      assert.equal(claimed?.claimedAt, clock.now(), 'the claim went first');
      assert.equal(deleted?.id, record.id);
      assert.deepEqual(await ls(drop), [], `round ${i}: ${json} / ${bin}`);
      assert.equal(store.getRecord(drop, record.id), undefined);
    }
  });

  test('removeEmptyDrops removes only empty folders of idle drops', async () => {
    const [withFile, empty, busy, junk] = [newDropKey(), newDropKey(), newDropKey(), newDropKey()];
    await writeDropFile(dataDir, withFile, sampleRecord(clock.now()));
    const { store } = await open();
    for (const drop of [empty, busy, junk]) {
      await mkdir(join(dataDir, DROPS_DIR, drop), { recursive: true });
    }
    await writeFile(join(dataDir, DROPS_DIR, junk, 'notes.txt'), 'x');
    await mkdir(join(dataDir, DROPS_DIR, 'not-a-drop-key'));

    assert.equal(await store.removeEmptyDrops((drop) => drop === busy), 1);
    const left = (await readdir(join(dataDir, DROPS_DIR))).sort();
    assert.deepEqual(left, [withFile, busy, junk, 'not-a-drop-key'].sort());
    assert.equal(await store.removeEmptyDrops(() => false), 1, 'busy no more');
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
