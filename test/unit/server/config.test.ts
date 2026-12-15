import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { describe, test } from 'node:test';
import {
  ConfigError,
  type Env,
  loadConfig,
  parseBasePath,
  parsePort,
} from '../../../server/config.ts';
import { RUNTIME } from '../../../server/lib/runtime.ts';

const ROOT = resolve(import.meta.dirname, '../../..');

const GiB = 1024 ** 3;

function rejects(env: Env, pattern: RegExp): void {
  assert.throws(
    () => loadConfig(env),
    (err: unknown) => err instanceof ConfigError && pattern.test(err.message),
  );
}

describe('parsePort', () => {
  test('accepts 0..65535', () => {
    assert.equal(parsePort('0'), 0);
    assert.equal(parsePort('8080'), 8080);
    assert.equal(parsePort('65535'), 65535);
  });

  for (const bad of ['', '-1', '65536', '80a', '1e3', ' 80', '999999']) {
    test(`rejects ${JSON.stringify(bad)}`, () => assert.throws(() => parsePort(bad), RangeError));
  }
});

describe('parseBasePath', () => {
  const valid: Record<string, string> = {
    '': '',
    '/': '',
    '/drop': '/drop',
    '/drop/': '/drop',
    '/tools/dead-drop': '/tools/dead-drop',
    '/tools/dead-drop/': '/tools/dead-drop',
    '/a_b/c~d/v1.2': '/a_b/c~d/v1.2',
  };
  for (const [raw, normalised] of Object.entries(valid)) {
    test(`${JSON.stringify(raw)} → ${JSON.stringify(normalised)}`, () => {
      assert.equal(parseBasePath(raw), normalised);
    });
  }

  const invalid = {
    'no leading slash': 'drop',
    'only slashes': '//',
    'empty first segment': '//drop',
    'empty inner segment': '/a//b',
    'two trailing slashes': '/drop//',
    'dot segment': '/./drop',
    'dot-dot segment': '/a/../b',
    'hidden-looking segment': '/.well-known',
    space: '/my drop',
    'surrounding whitespace': ' /drop',
    'percent-encoding': '/my%20drop',
    query: '/drop?x=1',
    fragment: '/drop#top',
    backslash: '/a\\b',
    'non-ASCII': '/drøp',
    'full URL': 'https://example.com/drop',
  };
  for (const [name, raw] of Object.entries(invalid)) {
    test(`rejects ${name}: ${JSON.stringify(raw)}`, () => {
      assert.throws(() => parseBasePath(raw), RangeError);
    });
  }
});

describe('loadConfig', () => {
  test('defaults match docs/PLAN.md §6', () => {
    const c = loadConfig({});
    assert.equal(c.host, '127.0.0.1');
    assert.equal(c.port, 8080);
    assert.equal(c.dataDir, join(ROOT, 'data'));
    assert.deepEqual(c.web, { kind: 'folder', dir: join(ROOT, 'web', 'dist') });
    assert.equal(c.basePath, '');
    assert.equal(c.logLevel, 'info');
    assert.deepEqual(c.trustedProxies, ['127.0.0.1/32', '::1/128', '172.16.0.0/12']);
    assert.equal(c.kdfIterations, 600_000);
    assert.equal(c.powDifficulty, 19);
    assert.equal(c.ticketTtlMs, 6 * 3_600_000);
    assert.equal(c.burnGraceMs, 5 * 60_000);
    assert.equal(c.partialIdleMs, 600_000);
    assert.deepEqual(c.limits, {
      maxFileBytes: GiB,
      maxDropBytes: 2 * GiB,
      maxDropFiles: 50,
      keyDailyBytes: 5 * GiB,
      keyLiveBytes: 5 * GiB,
      keyLiveFiles: 10_000,
      maxTotalBytes: 20 * GiB,
      maxTotalFiles: 100_000,
      minFreeBytes: 5 * GiB,
      minFreePercent: 10,
    });
    assert.deepEqual(c.ttl, {
      choicesSeconds: [3600, 86_400, 3 * 86_400, 7 * 86_400],
      defaultSeconds: 86_400,
      maxSeconds: 7 * 86_400,
    });
    assert.deepEqual(c.rates, {
      sessionsPerIpHour: 30,
      emptyOpensPerHour: 300,
      uploadsPerIpHour: 200,
      activeUploadsPerIp: 4,
    });
    assert.equal(c.blobFallbackWarnBytes, 256 * 1024 ** 2);
    assert.equal(c.operator, null);
  });

  test('reads overrides with units', () => {
    const c = loadConfig({
      DD_HOST: '0.0.0.0',
      DD_PORT: '9000',
      DD_DATA_DIR: '/srv/dd',
      DD_MAX_FILE_BYTES: '500MiB',
      DD_MAX_TOTAL_BYTES: '100GB',
      DD_TTL_CHOICES: '30m, 2h',
      DD_DEFAULT_TTL: '2h',
      DD_MAX_TTL: '2h',
      DD_TICKET_TTL: '90m',
      DD_TRUSTED_PROXIES: '',
      DD_LOG_LEVEL: 'debug',
      DD_BASE_PATH: '/tools/drop/',
    });
    assert.equal(c.host, '0.0.0.0');
    assert.equal(c.basePath, '/tools/drop');
    assert.equal(c.port, 9000);
    assert.equal(c.dataDir, '/srv/dd');
    assert.equal(c.limits.maxFileBytes, 500 * 1024 ** 2);
    assert.equal(c.limits.maxTotalBytes, 100e9);
    assert.deepEqual(c.ttl.choicesSeconds, [1800, 7200]);
    assert.equal(c.ticketTtlMs, 90 * 60_000);
    assert.deepEqual(c.trustedProxies, []);
    assert.equal(c.logLevel, 'debug');
  });

  test('from source, relative folders resolve against the project folder', () => {
    assert.deepEqual(RUNTIME, { home: ROOT, web: null });
    const c = loadConfig({ DD_DATA_DIR: '../state', DD_WEB_DIR: 'public' });
    assert.equal(c.dataDir, resolve(ROOT, '../state'));
    assert.deepEqual(c.web, { kind: 'folder', dir: join(ROOT, 'public') });
    assert.equal(loadConfig({ DD_DATA_DIR: '/srv/dd' }).dataDir, '/srv/dd');
  });

  test('relative folders resolve against the folder the runtime names (M10)', () => {
    const c = loadConfig({ DD_DATA_DIR: 'state' }, { home: '/opt/dead-drop', web: null });
    assert.equal(c.dataDir, '/opt/dead-drop/state');
    assert.deepEqual(c.web, { kind: 'folder', dir: '/opt/dead-drop/web/dist' });
  });

  test('the single file serves its built-in page, beside a data folder of its own (M10)', () => {
    const files = new Map([['index.html', new Uint8Array([60])]]);
    const runtime = { home: '/opt/dead-drop', web: files };
    const c = loadConfig({}, runtime);
    assert.equal(c.dataDir, '/opt/dead-drop/data');
    assert.equal(c.web.kind, 'embedded');
    assert.equal(c.web.kind === 'embedded' && c.web.files, files);
    assert.equal(loadConfig({ DD_DATA_DIR: '../state' }, runtime).dataDir, '/opt/state');
    assert.equal(loadConfig({ DD_DATA_DIR: '/var/lib/dd' }, runtime).dataDir, '/var/lib/dd');
    for (const dir of ['web/dist', '/srv/web', '']) {
      assert.throws(
        () => loadConfig({ DD_WEB_DIR: dir }, runtime),
        (err: unknown) => err instanceof ConfigError && /^DD_WEB_DIR: /.test(err.message),
        dir,
      );
    }
  });

  test('unknown DD_* variables fail fast (typo protection)', () => {
    rejects({ DD_MAX_FILE_SIZE: '1GiB' }, /unknown setting\(s\): DD_MAX_FILE_SIZE/);
    assert.doesNotThrow(() => loadConfig({ HOME: '/root', PATH: '/bin' }));
  });

  test('bad values name the variable', () => {
    rejects({ DD_PORT: 'http' }, /^DD_PORT:/);
    rejects({ DD_MAX_FILE_BYTES: 'lots' }, /^DD_MAX_FILE_BYTES:/);
    rejects({ DD_MAX_FILE_BYTES: '0' }, /^DD_MAX_FILE_BYTES:/);
    rejects({ DD_TICKET_TTL: '6' }, /^DD_TICKET_TTL: duration needs a unit/);
    rejects({ DD_TTL_CHOICES: '1h,30s' }, /^DD_TTL_CHOICES:/);
    rejects({ DD_POW_DIFFICULTY: '41' }, /^DD_POW_DIFFICULTY:/);
    rejects({ DD_KDF_ITERATIONS: '1000' }, /^DD_KDF_ITERATIONS:/);
    rejects({ DD_MIN_FREE_PERCENT: '100' }, /^DD_MIN_FREE_PERCENT:/);
    rejects({ DD_MAX_TOTAL_FILES: '0' }, /^DD_MAX_TOTAL_FILES:/);
    rejects({ DD_EMPTY_OPENS_PER_HOUR: '0' }, /^DD_EMPTY_OPENS_PER_HOUR:/);
    rejects({ DD_LOG_LEVEL: 'verbose' }, /^DD_LOG_LEVEL:/);
    rejects({ DD_TRUSTED_PROXIES: '10.0.0.0/33' }, /^DD_TRUSTED_PROXIES:/);
    rejects({ DD_BASE_PATH: 'drop' }, /^DD_BASE_PATH: must be "\/" or a path/);
    for (const value of ['yes', 'true', '1', 'ON', '']) {
      rejects({ DD_COVER: value }, /^DD_COVER: must be on or off/);
    }
  });

  test('DD_COVER: off by default, on or off, and only at the site’s root', () => {
    assert.equal(loadConfig({}).cover, false);
    assert.equal(loadConfig({ DD_COVER: 'off' }).cover, false);
    assert.equal(loadConfig({ DD_COVER: 'on' }).cover, true);
    assert.equal(loadConfig({ DD_COVER: 'on', DD_BASE_PATH: '/' }).cover, true);
    rejects({ DD_COVER: 'on', DD_BASE_PATH: '/tools/drop' }, /DD_COVER=on needs the site’s root/);
    assert.equal(loadConfig({ DD_COVER: 'off', DD_BASE_PATH: '/tools/drop' }).cover, false);
  });

  test('DD_OPERATOR_*: none by default, any of them alone, empty as unset (M17)', () => {
    const all = {
      DD_OPERATOR_NAME: '  Müller & Partner ',
      DD_OPERATOR_PRIVACY_URL: 'https://example.org/privacy',
      DD_OPERATOR_IMPRINT_URL: 'HTTPS://Example.org/imprint',
      DD_OPERATOR_CONTACT_URL: 'mailto:office@example.org',
    };
    assert.deepEqual(loadConfig(all).operator, {
      name: 'Müller & Partner',
      privacyUrl: 'https://example.org/privacy',
      imprintUrl: 'https://example.org/imprint',
      contactUrl: 'mailto:office@example.org',
    });
    assert.deepEqual(loadConfig({ DD_OPERATOR_IMPRINT_URL: 'https://example.org/i' }).operator, {
      imprintUrl: 'https://example.org/i',
    });
    assert.deepEqual(
      loadConfig({ DD_OPERATOR_NAME: 'Acme', DD_OPERATOR_CONTACT_URL: ' ' }).operator,
      {
        name: 'Acme',
      },
    );
    const empty = {
      DD_OPERATOR_NAME: '',
      DD_OPERATOR_PRIVACY_URL: '',
      DD_OPERATOR_IMPRINT_URL: '  ',
      DD_OPERATOR_CONTACT_URL: '',
    };
    assert.equal(loadConfig(empty).operator, null);
    assert.equal(loadConfig({ ...empty, DD_BASE_PATH: '/tools/drop' }).operator, null);
  });

  test('DD_OPERATOR_*: bad values name the variable (M17)', () => {
    rejects({ DD_OPERATOR_NAME: 'a'.repeat(101) }, /^DD_OPERATOR_NAME: must be at most 100/);
    rejects({ DD_OPERATOR_NAME: 'Acme\nLtd' }, /^DD_OPERATOR_NAME: must be one line of text/);
    for (const key of ['DD_OPERATOR_PRIVACY_URL', 'DD_OPERATOR_IMPRINT_URL']) {
      for (const value of [
        'http://example.org/',
        'javascript:alert(1)',
        '/privacy',
        'mailto:a@b.c',
      ]) {
        rejects({ [key]: value }, new RegExp(`^${key}: must be an absolute https: URL`));
      }
    }
    for (const value of ['http://example.org/', 'javascript:alert(1)', 'data:,x', 'contact']) {
      rejects(
        { DD_OPERATOR_CONTACT_URL: value },
        /^DD_OPERATOR_CONTACT_URL: must be an absolute https: or mailto: URL/,
      );
    }
    rejects(
      { DD_OPERATOR_PRIVACY_URL: 'https://me:pw@example.org/' },
      /^DD_OPERATOR_PRIVACY_URL: must not hold a user name or password/,
    );
  });

  test('DD_OPERATOR_*: refused in cover mode, which names nobody (M17)', () => {
    rejects(
      { DD_COVER: 'on', DD_OPERATOR_NAME: 'Acme' },
      /^DD_COVER=on shows no operator details: unset DD_OPERATOR_NAME$/,
    );
    rejects(
      {
        DD_COVER: 'on',
        DD_OPERATOR_PRIVACY_URL: 'https://example.org/p',
        DD_OPERATOR_CONTACT_URL: 'mailto:a@example.org',
      },
      /unset DD_OPERATOR_PRIVACY_URL, DD_OPERATOR_CONTACT_URL$/,
    );
    const empty = { DD_COVER: 'on', DD_OPERATOR_NAME: '', DD_OPERATOR_IMPRINT_URL: ' ' };
    assert.equal(loadConfig(empty).operator, null);
  });

  test('contradictory settings are rejected', () => {
    rejects({ DD_MAX_FILE_BYTES: '3GiB' }, /DD_MAX_FILE_BYTES exceeds DD_MAX_DROP_BYTES/);
    rejects({ DD_MAX_DROP_BYTES: '30GiB' }, /DD_MAX_DROP_BYTES exceeds DD_MAX_TOTAL_BYTES/);
    rejects({ DD_MAX_TOTAL_FILES: '49' }, /DD_MAX_DROP_FILES exceeds DD_MAX_TOTAL_FILES/);
    assert.equal(loadConfig({ DD_MAX_TOTAL_FILES: '50' }).limits.maxTotalFiles, 50);
    rejects({ DD_KEY_DAILY_BYTES: '100MiB' }, /per-key quota/);
    // Each file counts as at least 8 KiB, so a smaller quota could take no file at all.
    const small = { DD_MAX_FILE_BYTES: '4KiB' };
    rejects({ ...small, DD_MAX_DROP_BYTES: '8191' }, /DD_MAX_DROP_BYTES is below 8 KiB/);
    rejects({ ...small, DD_KEY_DAILY_BYTES: '8191' }, /DD_KEY_DAILY_BYTES is below 8 KiB/);
    rejects({ ...small, DD_KEY_LIVE_BYTES: '8191' }, /DD_KEY_LIVE_BYTES is below 8 KiB/);
    assert.equal(loadConfig({ ...small, DD_MAX_DROP_BYTES: '8KiB' }).limits.maxDropBytes, 8192);
    rejects({ DD_TTL_CHOICES: '1h,1h' }, /duplicates/);
    rejects({ DD_TTL_CHOICES: '1h,14d' }, /above DD_MAX_TTL/);
    rejects({ DD_DEFAULT_TTL: '2h' }, /DD_DEFAULT_TTL must be one of DD_TTL_CHOICES/);
  });
});
