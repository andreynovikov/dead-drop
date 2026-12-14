import assert from 'node:assert/strict';
import { mkdir, mkdtemp, open, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, type TestContext, test } from 'node:test';
import { KEY_USAGE_FILE } from '../../../server/domain/key-usage.ts';
import { hashKey, KEYS_FILE, UPLOAD_KEY_PATTERN } from '../../../server/domain/keys.ts';
import { readPicture } from '../../../shared/picture.ts';
import { addKeyWithCli, readKeys, runKeys } from '../../helpers/cli.ts';
import { newDropKey, sampleRecord, writeDropFile } from '../../helpers/fixtures.ts';
import { readPng } from '../../helpers/pictures.ts';

const NOW = Date.UTC(2026, 11, 7, 12, 0, 0);
const DAY = 86_400_000;

describe('dead-drop keys', () => {
  let root: string;
  let dataDir: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'dead-drop-cli-'));
    dataDir = join(root, 'data'); // doesn't exist yet: `keys add` may run before the first `serve`
  });
  afterEach(() => rm(root, { recursive: true, force: true }));

  const keys = (...args: string[]) => runKeys(dataDir, args, { now: NOW });
  const keysFile = () => readFile(join(dataDir, KEYS_FILE), 'utf8');

  describe('usage', () => {
    test('help', async () => {
      const result = await keys('help');
      assert.equal(result.code, 0);
      assert.match(result.stdout, /add <label>/);
      assert.match(result.stdout, /revoke <label\|id> \[--purge\]/);
      assert.match(result.stdout, /--picture writes the key drawn as a picture \(PNG\) to stdout/);
    });

    for (const args of [
      [],
      ['frobnicate'],
      ['add'],
      ['add', 'a', 'b'],
      ['add', 'a', '--colour', 'red'],
      ['revoke'],
      ['list', 'extra'],
      ['revoke', 'a', '--purge=yes'],
      ['add', 'a', '--picture=yes'],
      ['list', '--picture'],
    ]) {
      test(`exit 2 for: keys ${args.join(' ')}`, async () => {
        const result = await keys(...args);
        assert.equal(result.code, 2);
        assert.equal(result.stdout, '');
        assert.match(
          result.stderr,
          /^dead-drop keys: .*\nRun "dead-drop keys help" for usage\.\n$/,
        );
      });
    }
  });

  describe('add', () => {
    test('prints the key once on stdout and stores only its hash', async () => {
      const result = await keys('add', 'alice');
      assert.equal(result.code, 0);
      const key = result.stdout.trim();
      assert.match(key, UPLOAD_KEY_PATTERN);
      assert.equal(result.stdout, `${key}\n`, 'stdout is just the key');
      assert.match(result.stderr, /Added upload key "alice" \(id [\w-]{8}\)/);
      assert.match(result.stderr, /expires: never/);
      assert.match(
        result.stderr,
        /quotas: {2}5 GiB per 24 h, 5 GiB and 10000 files stored at once/,
      );
      assert.ok(!result.stderr.includes(key));

      const text = await keysFile();
      assert.ok(!text.includes(key.slice(4)), 'the key itself is never written');
      const [record] = (await readKeys(dataDir)).keys;
      assert.equal(record?.sha256, hashKey(key));
      assert.equal(record?.createdAt, NOW);

      assert.equal((await stat(join(dataDir, KEYS_FILE))).mode & 0o777, 0o600);
      assert.equal((await stat(dataDir)).mode & 0o777, 0o700);
      assert.deepEqual(await readdir(dataDir), [KEYS_FILE], 'no lock or temp file left');
    });

    test('--picture: the key drawn as a PNG on stdout, its text on stderr', async () => {
      const result = await keys('add', 'alice', '--picture');
      assert.equal(result.code, 0);
      const key = result.stderr.trimEnd().split('\n').at(-1) ?? '';
      assert.match(key, UPLOAD_KEY_PATTERN);
      assert.match(result.stderr, /Added upload key "alice"/);
      assert.match(result.stderr, /The picture is the key: anyone who has it can upload/);
      assert.match(result.stderr, /Key pictures are tall and grey/);

      const png = readPng(result.stdoutBytes);
      assert.deepEqual([png.width, png.height], [1024, 1280]);
      assert.deepEqual(readPicture(png), { kind: 'key', key });
      assert.equal((await readKeys(dataDir)).keys[0]?.sha256, hashKey(key));
      assert.ok(!(await keysFile()).includes(key.slice(4)), 'the key itself is never written');
    });

    test('--picture refuses a terminal before adding a key; text keys don’t', async () => {
      const refused = await runKeys(dataDir, ['add', 'alice', '--picture'], {
        now: NOW,
        terminal: true,
      });
      assert.equal(refused.code, 2);
      assert.equal(refused.stdout, '');
      assert.match(refused.stderr, /--picture writes a PNG to stdout: redirect it to a file/);
      await assert.rejects(keysFile(), { code: 'ENOENT' }, 'no key was added');

      const text = await runKeys(dataDir, ['add', 'alice'], { now: NOW, terminal: true });
      assert.equal(text.code, 0);
      assert.match(text.stdout.trim(), UPLOAD_KEY_PATTERN);
      assert.ok(!text.stderr.includes('picture'));
    });

    test('expiry and quotas', async () => {
      const result = await keys(
        'add',
        'Team Berlin',
        '--expires',
        '2026-12-31',
        '--daily',
        '1.5GiB',
        '--live',
        '2GB',
        '--files',
        '500',
      );
      assert.equal(result.code, 0);
      assert.match(result.stderr, /expires: 2027-01-01 00:00 UTC/);
      assert.match(result.stderr, /1\.5 GiB per 24 h, 1\.9 GiB and 500 files stored at once/);
      assert.doesNotMatch(result.stderr, /note:/);
      const [record] = (await readKeys(dataDir)).keys;
      assert.equal(record?.label, 'Team Berlin');
      assert.equal(record?.expiresAt, Date.UTC(2027, 0, 1));
      assert.deepEqual(record?.quota, {
        dailyBytes: 1.5 * 1024 ** 3,
        liveBytes: 2e9,
        liveFiles: 500,
      });

      const relative = await keys('add', 'temp', '--expires', '7d');
      assert.equal((await readKeys(dataDir)).keys[1]?.expiresAt, NOW + 7 * DAY);
      assert.equal(relative.code, 0);
    });

    test('warns when a quota is too small for the largest file', async () => {
      const result = await keys('add', 'tiny', '--live', '100MiB');
      assert.equal(result.code, 0);
      assert.match(result.stderr, /note: {4}a quota is below DD_MAX_FILE_BYTES \(1 GiB\)/);
    });

    const badOptions: [string[], RegExp][] = [
      [['--expires', '2026-12-06'], /--expires: "2026-12-06" is not in the future/],
      [['--expires', '2027-02-30'], /--expires: not a calendar date/],
      [['--expires', 'next week'], /--expires: expected YYYY-MM-DD/],
      [['--expires', '30'], /--expires: duration needs a unit/],
      [['--daily', 'lots'], /--daily: not a size/],
      [['--daily', '0'], /--daily: must be more than 0 bytes/],
      [['--live', '1PB'], /--live: unknown size unit/],
      [['--live'], /argument missing/],
      [['--files', '0'], /--files: must be a whole number from 1/],
      [['--files', '2.5'], /--files: must be a whole number from 1/],
      [['--files', '1e3'], /--files: must be a whole number from 1/],
    ];
    for (const [options, pattern] of badOptions) {
      test(`rejects ${options.join(' ')}`, async () => {
        const result = await keys('add', 'alice', ...options);
        assert.equal(result.code, 2);
        assert.match(result.stderr, pattern);
        assert.equal(result.stdout, '');
        await assert.rejects(stat(dataDir), 'nothing written');
      });
    }

    test('refuses to write keys.json as anyone but the data directory’s owner', async () => {
      await keys('add', 'alice');
      const before = await keysFile();
      const stranger = (process.getuid?.() ?? 0) + 1;
      for (const args of [
        ['revoke', 'alice'],
        ['add', 'bob'],
      ]) {
        const result = await runKeys(dataDir, args, { now: NOW, uid: stranger });
        assert.equal(result.code, 1);
        assert.match(
          result.stderr,
          new RegExp(`belongs to user \\d+, but this runs as user ${stranger}`),
        );
        assert.equal(result.stdout, '');
      }
      assert.equal(await keysFile(), before);
      assert.deepEqual(await readdir(dataDir), [KEYS_FILE], 'no lock or temp file left');
    });

    test('as root, hands keys.json to the data directory’s owner', async (t: TestContext) => {
      await mkdir(dataDir, { recursive: true });
      const probe = await open(join(root, 'probe'), 'w');
      const fileHandle = Object.getPrototypeOf(probe) as { chown: () => Promise<void> };
      await probe.close();
      const chown = t.mock.method(fileHandle, 'chown'); // still calls the real one

      assert.equal((await keys('add', 'alice')).code, 0);
      assert.equal(chown.mock.callCount(), 0, 'the owner itself hands nothing over');
      const result = await runKeys(dataDir, ['add', 'bob'], { now: NOW, uid: 0 });
      assert.equal(result.code, 0);
      const dir = await stat(dataDir);
      assert.deepEqual(
        chown.mock.calls.map((call) => call.arguments),
        [[dir.uid, dir.gid]],
      );
      assert.equal((await readKeys(dataDir)).keys.length, 2);
    });

    test('rejects a duplicate label (any case) and a bad label', async () => {
      await keys('add', 'alice');
      const before = await keysFile();
      const duplicate = await keys('add', 'ALICE');
      assert.equal(duplicate.code, 1);
      assert.match(duplicate.stderr, /a key labelled "ALICE" already exists/);
      const bad = await keys('add', '../etc');
      assert.equal(bad.code, 1);
      assert.match(bad.stderr, /a label is 1–64/);
      assert.equal(await keysFile(), before);
    });

    test('a broken keys.json is reported and left alone', async () => {
      await keys('add', 'alice');
      await writeFile(join(dataDir, KEYS_FILE), '{"version":1,');
      const result = await keys('add', 'bob');
      assert.equal(result.code, 1);
      assert.match(
        result.stderr,
        /keys\.json is invalid \(not valid JSON\); fix it or restore a backup/,
      );
      assert.equal(await keysFile(), '{"version":1,');
    });

    test('refuses while another keys command holds the lock', async () => {
      await keys('add', 'alice');
      await writeFile(join(dataDir, `${KEYS_FILE}.lock`), `${process.pid}\n`);
      const result = await keys('add', 'bob');
      assert.equal(result.code, 1);
      assert.match(result.stderr, /keys\.json\.lock is held by another process/);
      assert.equal((await readKeys(dataDir)).keys.length, 1);
    });

    test('configuration errors are reported', async () => {
      const result = await runKeys(dataDir, ['add', 'alice'], { env: { DD_MAX_FILE_SIZE: '1' } });
      assert.equal(result.code, 1);
      assert.match(result.stderr, /^Configuration error: unknown setting/);
    });
  });

  describe('revoke', () => {
    test('by label or ID; again only to add a purge', async () => {
      const alice = await addKeyWithCli(dataDir, 'alice');
      const bob = await addKeyWithCli(dataDir, 'bob');

      const byLabel = await keys('revoke', 'Alice');
      assert.equal(byLabel.code, 0);
      assert.match(
        byLabel.stdout,
        new RegExp(`Revoked upload key "alice" \\(id ${alice.record.id}\\)`),
      );
      assert.doesNotMatch(byLabel.stdout, /deleted/);

      const again = await keys('revoke', 'alice');
      assert.equal(again.code, 1);
      assert.match(again.stderr, /already revoked/);

      const purge = await keys('revoke', alice.record.id, '--purge');
      assert.equal(purge.code, 0);
      assert.match(purge.stdout, /was already revoked\.\nIt has no stored files\./);

      const byId = await keys('revoke', bob.record.id);
      assert.equal(byId.code, 0);
      const file = await readKeys(dataDir);
      assert.deepEqual(
        file.keys.map((k) => [k.label, k.revokedAt, k.purge]),
        [
          ['alice', NOW, true],
          ['bob', NOW, undefined],
        ],
      );
    });

    test('--purge reports what the server will delete', async () => {
      const alice = await addKeyWithCli(dataDir, 'alice');
      const drop = newDropKey();
      await writeDropFile(dataDir, drop, sampleRecord(NOW, { keyId: alice.record.id, size: 1024 }));
      await writeDropFile(dataDir, drop, sampleRecord(NOW, { keyId: alice.record.id, size: 2048 }));
      const result = await keys('revoke', 'alice', '--purge');
      assert.equal(result.code, 0);
      assert.match(
        result.stdout,
        /Its 2 file\(s\) \(3 KiB\) will be deleted by the server within 2 s/,
      );
      assert.equal(
        (await readdir(join(dataDir, 'drops', drop))).length,
        4,
        'the CLI deletes nothing itself',
      );
    });

    test('unknown keys', async () => {
      await keys('add', 'alice');
      const result = await keys('revoke', 'mallory');
      assert.equal(result.code, 1);
      assert.match(result.stderr, /no key with label or ID "mallory"/);
    });
  });

  describe('list', () => {
    test('says when there are no keys', async () => {
      const result = await keys('list');
      assert.equal(result.code, 0);
      assert.match(result.stdout, /No upload keys, so uploads are disabled/);
    });

    test('shows status, quotas and usage per key', async () => {
      const alice = await addKeyWithCli(dataDir, 'alice', '--live', '2GiB', '--files', '50');
      const bob = await addKeyWithCli(dataDir, 'bob', '--expires', '1h');
      await addKeyWithCli(dataDir, 'carol');
      await keys('revoke', 'carol', '--purge');
      const drop = newDropKey();
      await writeDropFile(
        dataDir,
        drop,
        sampleRecord(Date.now(), { keyId: alice.record.id, size: 3 * 1024 ** 2 }),
      );
      // An empty file counts as 8 KiB against its key's live quota (review M2).
      await writeDropFile(
        dataDir,
        drop,
        sampleRecord(Date.now(), { keyId: bob.record.id, size: 0 }),
      );
      await writeFile(
        join(dataDir, KEY_USAGE_FILE),
        JSON.stringify({
          version: 1,
          keys: {
            [alice.record.id]: {
              totalBytes: 10 * 1024 ** 2,
              hourly24h: [[NOW - 3_600_000, 4 * 1024 ** 2]],
              lastUsedDay: '2026-12-07',
            },
          },
        }),
      );

      const result = await runKeys(dataDir, ['list'], { now: NOW });
      assert.equal(result.code, 0);
      const lines = result.stdout.split('\n');
      assert.match(
        lines[0] ?? '',
        /^ID\s+LABEL\s+STATUS\s+CREATED\s+EXPIRES\s+24H\s+STORED\s+FILES\s+TOTAL\s+LAST USED$/,
      );
      const row = (label: string) => lines.find((l) => l.includes(` ${label} `)) ?? '';
      assert.match(
        row('alice'),
        new RegExp(
          `^${alice.record.id}\\s+alice\\s+active\\s+\\d{4}-\\d\\d-\\d\\d\\s+never\\s+4 MiB / 5 GiB\\s+3 MiB / 2 GiB\\s+1 / 50\\s+10 MiB\\s+2026-12-07$`,
        ),
      );
      assert.match(row('bob'), /\sactive\s.*\s8 KiB \/ 5 GiB\s+1 \/ 10000\s/);
      assert.match(row('carol'), /\spurged\s.*\s0 B\s+never$/);
      assert.match(result.stdout, /lag the server by up to a minute/);
      assert.ok(!result.stdout.includes(alice.key) && !result.stdout.includes(alice.record.sha256));

      const later = await runKeys(dataDir, ['list'], { now: Date.now() + 2 * 3_600_000 });
      assert.match(
        later.stdout.split('\n').find((l) => l.includes(bob.record.id)) ?? '',
        /\sexpired\s/,
      );
    });
  });
});
