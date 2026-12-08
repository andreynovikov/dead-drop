import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { describe, test } from 'node:test';
import {
  addKey,
  EMPTY_KEYS_FILE,
  hashKey,
  KEY_LABEL_PATTERN,
  KeyCommandError,
  type KeyRecord,
  type KeysFile,
  KeysFileError,
  keyStatus,
  parseExpiry,
  parseKeysFile,
  revokeKey,
  serializeKeysFile,
  UPLOAD_KEY_PATTERN,
} from '../../../server/domain/keys.ts';
import { KEY_ID_PATTERN } from '../../../server/domain/records.ts';

const NOW = Date.UTC(2026, 11, 7, 12, 0, 0);
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

const commandError = (pattern: RegExp) => (err: unknown) =>
  err instanceof KeyCommandError && pattern.test(err.message);
const fileError = (pattern: RegExp) => (err: unknown) =>
  err instanceof KeysFileError && pattern.test(err.message);

function withKeys(...labels: string[]): KeysFile {
  let file = EMPTY_KEYS_FILE;
  for (const label of labels) file = addKey(file, { label }, NOW).file;
  return file;
}

describe('addKey', () => {
  test('creates a 256-bit key and stores only its hash', () => {
    const { file, record, key } = addKey(EMPTY_KEYS_FILE, { label: '  alice ' }, NOW);
    assert.match(key, UPLOAD_KEY_PATTERN);
    assert.match(record.id, KEY_ID_PATTERN);
    assert.deepEqual(record, {
      id: record.id,
      label: 'alice',
      sha256: hashKey(key),
      createdAt: NOW,
      quota: {},
    });
    assert.deepEqual(file.keys, [record]);
    assert.ok(!serializeKeysFile(file).includes(key.slice(4)));
  });

  test('stores expiry and quotas', () => {
    const { record } = addKey(
      EMPTY_KEYS_FILE,
      { label: 'bob', expiresAt: NOW + DAY, dailyBytes: 100, liveBytes: 200, liveFiles: 3 },
      NOW,
    );
    assert.equal(record.expiresAt, NOW + DAY);
    assert.deepEqual(record.quota, { dailyBytes: 100, liveBytes: 200, liveFiles: 3 });
  });

  test('keys and IDs are unique', () => {
    const first = addKey(EMPTY_KEYS_FILE, { label: 'a' }, NOW);
    const second = addKey(first.file, { label: 'b' }, NOW);
    assert.notEqual(first.key, second.key);
    assert.notEqual(first.record.id, second.record.id);

    // Even when the random source repeats an ID.
    let idCalls = 0;
    const random = (n: number) =>
      n === 6 ? new Uint8Array(6).fill(idCalls++ < 2 ? 0 : 1) : randomBytes(n);
    const x = addKey(EMPTY_KEYS_FILE, { label: 'x' }, NOW, random);
    const y = addKey(x.file, { label: 'y' }, NOW, random);
    assert.equal(x.record.id, 'AAAAAAAA');
    assert.notEqual(y.record.id, x.record.id);
  });

  test('an ID never starts with "-", which the command line would take for an option', () => {
    // 0xf8 encodes as "-Pj4-Pj4"; the second draw, zeros, as "AAAAAAAA".
    let idCalls = 0;
    const random = (n: number) =>
      n === 6 ? new Uint8Array(6).fill(idCalls++ === 0 ? 0xf8 : 0) : randomBytes(n);
    assert.equal(addKey(EMPTY_KEYS_FILE, { label: 'a' }, NOW, random).record.id, 'AAAAAAAA');
    assert.equal(idCalls, 2);
  });

  for (const label of [
    '',
    '   ',
    '-x',
    '.hidden',
    'a/b',
    'a\\b',
    'tab\tbed',
    '<b>',
    'x'.repeat(65),
  ]) {
    test(`rejects the label ${JSON.stringify(label)}`, () => {
      assert.throws(() => addKey(EMPTY_KEYS_FILE, { label }, NOW), commandError(/label/));
    });
  }

  test('accepts non-ASCII labels', () => {
    assert.equal(addKey(EMPTY_KEYS_FILE, { label: 'Zoë Müller' }, NOW).record.label, 'Zoë Müller');
    assert.match('Team 2 ops@site.example', KEY_LABEL_PATTERN);
  });

  test('a label is unique among unrevoked keys, ignoring case', () => {
    const file = withKeys('alice');
    assert.throws(() => addKey(file, { label: 'ALICE' }, NOW), commandError(/already exists/));
    const revoked = revokeKey(file, 'alice', { purge: false }, NOW).file;
    assert.equal(addKey(revoked, { label: 'alice' }, NOW).file.keys.length, 2);
  });

  test('rejects a past expiry and non-positive quotas', () => {
    assert.throws(
      () => addKey(EMPTY_KEYS_FILE, { label: 'a', expiresAt: NOW }, NOW),
      commandError(/future/),
    );
    for (const quota of [0, -1, 1.5]) {
      assert.throws(
        () => addKey(EMPTY_KEYS_FILE, { label: 'a', dailyBytes: quota }, NOW),
        commandError(/positive/),
      );
    }
  });
});

describe('revokeKey', () => {
  test('by label or by ID', () => {
    const file = withKeys('alice', 'bob');
    const byLabel = revokeKey(file, 'Alice', { purge: false }, NOW + 1);
    assert.equal(byLabel.record.label, 'alice');
    assert.equal(byLabel.record.revokedAt, NOW + 1);
    assert.equal(byLabel.record.purge, undefined);
    assert.equal(byLabel.newlyRevoked, true);

    const bob = file.keys[1] as KeyRecord;
    const byId = revokeKey(file, bob.id, { purge: true }, NOW);
    assert.equal(byId.record.id, bob.id);
    assert.equal(byId.record.purge, true);
    // Other keys are untouched.
    assert.deepEqual(byId.file.keys[0], file.keys[0]);
  });

  test('revoking again only adds a purge', () => {
    const revoked = revokeKey(withKeys('alice'), 'alice', { purge: false }, NOW).file;
    assert.throws(
      () => revokeKey(revoked, 'alice', { purge: false }, NOW + 5),
      commandError(/already revoked$/),
    );
    const purged = revokeKey(revoked, 'alice', { purge: true }, NOW + 5);
    assert.equal(purged.newlyRevoked, false);
    assert.equal(purged.record.revokedAt, NOW, 'keeps the original revocation time');
    assert.equal(purged.record.purge, true);
    assert.throws(
      () => revokeKey(purged.file, 'alice', { purge: true }, NOW),
      commandError(/already revoked and purged/),
    );
  });

  test('a label prefers the unrevoked key; several revoked ones need the ID', () => {
    let file = withKeys('alice');
    file = revokeKey(file, 'alice', { purge: false }, NOW).file;
    file = addKey(file, { label: 'alice' }, NOW).file;
    const live = revokeKey(file, 'alice', { purge: false }, NOW);
    assert.equal(live.record.id, file.keys[1]?.id);
    assert.throws(
      () => revokeKey(live.file, 'alice', { purge: true }, NOW),
      commandError(/use the key ID/),
    );
  });

  test('unknown selector', () => {
    assert.throws(
      () => revokeKey(withKeys('alice'), 'mallory', { purge: false }, NOW),
      commandError(/no key/),
    );
  });
});

describe('keyStatus', () => {
  const { record } = addKey(EMPTY_KEYS_FILE, { label: 'a', expiresAt: NOW + HOUR }, NOW);
  test('active until the expiry instant, then expired; revoked wins', () => {
    assert.equal(keyStatus(record, NOW + HOUR - 1), 'active');
    assert.equal(keyStatus(record, NOW + HOUR), 'expired');
    assert.equal(keyStatus({ ...record, revokedAt: NOW }, NOW), 'revoked');
    assert.equal(keyStatus({ ...record, revokedAt: NOW }, NOW + 2 * HOUR), 'revoked');
  });
});

describe('parseKeysFile', () => {
  const sample = (): Record<string, unknown> => ({
    id: 'AbCd1234',
    label: 'alice',
    sha256: 'a'.repeat(64),
    createdAt: NOW,
    quota: {},
  });
  const parse = (...keys: unknown[]) => parseKeysFile({ version: 1, keys });

  test('round-trips what the CLI writes', () => {
    let file = withKeys('alice', 'bob');
    file = addKey(file, { label: 'carol', expiresAt: NOW + DAY, liveBytes: 5 }, NOW).file;
    file = revokeKey(file, 'bob', { purge: true }, NOW).file;
    assert.deepEqual(parseKeysFile(JSON.parse(serializeKeysFile(file))), file);
  });

  test('hand-edit friendly: null optionals and a missing quota are fine', () => {
    const { quota: _quota, ...noQuota } = sample();
    const [a, b] = parse(
      { ...sample(), expiresAt: null, revokedAt: null, purge: null, quota: { dailyBytes: null } },
      { ...noQuota, id: 'other123', label: 'bob', sha256: 'b'.repeat(64) },
    ).keys;
    assert.deepEqual(a, {
      id: 'AbCd1234',
      label: 'alice',
      sha256: 'a'.repeat(64),
      createdAt: NOW,
      quota: {},
    });
    assert.deepEqual(b?.quota, {});
  });

  const bad: [string, unknown, RegExp][] = [
    ['not an object', [], /JSON object/],
    ['another version', { version: 2, keys: [] }, /version/],
    ['keys not an array', { version: 1, keys: {} }, /"keys" must be an array/],
    ['an unknown top-level field', { version: 1, keys: [], extra: 1 }, /unknown field\(s\): extra/],
  ];
  for (const [name, value, pattern] of bad) {
    test(`rejects ${name}`, () => assert.throws(() => parseKeysFile(value), fileError(pattern)));
  }

  const badEntries: [string, Record<string, unknown>, RegExp][] = [
    ['a typo in a field name', { expiresat: NOW }, /keys\[0\] has unknown field\(s\): expiresat/],
    ['a bad ID', { id: 'a/b' }, /keys\[0\]\.id/],
    ['a bad label', { label: '' }, /keys\[0\]\.label/],
    ['an uppercase hash', { sha256: 'A'.repeat(64) }, /keys\[0\]\.sha256/],
    ['a string timestamp', { createdAt: '2026-12-07' }, /keys\[0\]\.createdAt/],
    ['a negative expiry', { expiresAt: -1 }, /keys\[0\]\.expiresAt/],
    ['a zero quota', { quota: { dailyBytes: 0 } }, /quota\.dailyBytes/],
    ['an unknown quota', { quota: { weekly: 1 } }, /quota has unknown field/],
    ['purge without revocation', { purge: true }, /purge requires revokedAt/],
    ['a non-boolean purge', { revokedAt: NOW, purge: 'yes' }, /purge must be true or false/],
  ];
  for (const [name, patch, pattern] of badEntries) {
    test(`rejects ${name}`, () => {
      assert.throws(() => parse({ ...sample(), ...patch }), fileError(pattern));
    });
  }

  test('rejects duplicates', () => {
    const other = { ...sample(), id: 'other123', label: 'bob', sha256: 'b'.repeat(64) };
    assert.throws(
      () => parse(sample(), { ...other, id: 'AbCd1234' }),
      fileError(/id is a duplicate/),
    );
    assert.throws(
      () => parse(sample(), { ...other, sha256: 'a'.repeat(64) }),
      fileError(/sha256 is a duplicate/),
    );
    assert.throws(
      () => parse(sample(), { ...other, label: 'ALICE' }),
      fileError(/duplicates another unrevoked key/),
    );
    assert.equal(parse(sample(), { ...other, label: 'alice', revokedAt: NOW }).keys.length, 2);
  });

  test('error messages never quote values', () => {
    const secretish = 'f'.repeat(63);
    assert.throws(
      () => parse({ ...sample(), sha256: secretish }),
      (err: unknown) => err instanceof KeysFileError && !err.message.includes(secretish),
    );
  });
});

describe('parseExpiry', () => {
  const ok: [string, number][] = [
    ['2026-12-31', Date.UTC(2027, 0, 1)],
    ['2026-12-07', Date.UTC(2026, 11, 8)],
    ['2027-01-31T18:00+01:00', Date.UTC(2027, 0, 31, 17)],
    ['2027-01-31T18:00Z', Date.UTC(2027, 0, 31, 18)],
    ['2027-01-31T18:00:30.5-05:00', Date.UTC(2027, 0, 31, 23, 0, 30, 500)],
    ['30d', NOW + 30 * DAY],
    ['12h', NOW + 12 * HOUR],
    [' 90m ', NOW + 90 * 60_000],
  ];
  for (const [text, expected] of ok) {
    test(`${JSON.stringify(text)}`, () => assert.equal(parseExpiry(text, NOW), expected));
  }

  const bad: [string, RegExp][] = [
    ['2026-12-06', /not in the future/],
    ['2027-02-30', /not a calendar date/],
    ['2027-13-01', /not a calendar date/],
    ['2027-01-31T18:00', /time zone/],
    ['30', /unit/],
    ['-1d', /expected/],
    ['tomorrow', /expected/],
    ['', /expected/],
    ['0s', /not in the future/],
  ];
  for (const [text, pattern] of bad) {
    test(`rejects ${JSON.stringify(text)}`, () => {
      assert.throws(
        () => parseExpiry(text, NOW),
        (err: unknown) => err instanceof RangeError && pattern.test(err.message),
      );
    });
  }
});
