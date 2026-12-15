/**
 * The settings file (M18): DD_CONFIG names a YAML file whose settings a variable overrides, each
 * read as its variable is, with errors that say where a value came from.
 */
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, describe, test } from 'node:test';
import {
  type Config,
  ConfigError,
  type Env,
  FILE_KEYS,
  loadConfig,
  loadSettings,
  SETTINGS_FILE_MAX_BYTES,
} from '../../../server/config.ts';
import type { Runtime } from '../../../server/lib/runtime.ts';

const ROOT = resolve(import.meta.dirname, '../../..');
const EXAMPLE = join(ROOT, 'deploy/dead-drop.example.yaml');
const dir = mkdtempSync(join(tmpdir(), 'dead-drop-settings-'));
after(() => rmSync(dir, { recursive: true, force: true }));

let files = 0;
/** Writes `text` to a new file and returns its path. */
function settingsFile(text: string | Uint8Array): string {
  const path = join(dir, `settings-${++files}.yaml`);
  writeFileSync(path, text);
  return path;
}

function rejects(env: Env, pattern: RegExp, runtime?: Runtime): void {
  assert.throws(
    () => loadConfig(env, runtime),
    (err: unknown) => {
      assert.ok(err instanceof ConfigError, String(err));
      assert.match(err.message, pattern);
      return true;
    },
  );
}

type Setting = keyof typeof FILE_KEYS;

/** For each setting, two values other than its default, each valid with the other defaults. */
const ALTERNATIVES: Readonly<Record<Setting, readonly [string, string]>> = {
  DD_HOST: ['0.0.0.0', '::1'],
  DD_PORT: ['9000', '9001'],
  DD_BASE_PATH: ['/a', '/b/c'],
  DD_DATA_DIR: ['/srv/a', 'b'],
  DD_WEB_DIR: ['/srv/web-a', 'web-b'],
  DD_LOG_LEVEL: ['debug', 'warn'],
  DD_TRUSTED_PROXIES: ['10.0.0.1, ::1/128', ''],
  DD_MAX_FILE_BYTES: ['500MiB', '600MiB'],
  DD_MAX_DROP_BYTES: ['1500MiB', '1600MiB'],
  DD_MAX_DROP_FILES: ['40', '30'],
  DD_MAX_TOTAL_BYTES: ['30GiB', '40GiB'],
  DD_MAX_TOTAL_FILES: ['90000', '80000'],
  DD_MIN_FREE_BYTES: ['1GiB', '0'],
  DD_MIN_FREE_PERCENT: ['5', '0'],
  DD_KEY_DAILY_BYTES: ['6GiB', '7GiB'],
  DD_KEY_LIVE_BYTES: ['6GiB', '7GiB'],
  DD_KEY_LIVE_FILES: ['20', '30'],
  DD_TTL_CHOICES: ['1d,2d', '1d, 3d'],
  DD_DEFAULT_TTL: ['1h', '3d'],
  DD_MAX_TTL: ['8d', '9d'],
  DD_BURN_GRACE: ['0s', '1m'],
  DD_PARTIAL_IDLE: ['5m', '20m'],
  DD_SESSIONS_PER_IP_HOUR: ['10', '20'],
  DD_EMPTY_OPENS_PER_HOUR: ['100', '200'],
  DD_UPLOADS_PER_IP_HOUR: ['100', '50'],
  DD_ACTIVE_UPLOADS_PER_IP: ['2', '3'],
  DD_POW_DIFFICULTY: ['10', '12'],
  DD_TICKET_TTL: ['1h', '2h'],
  DD_COVER: ['on', 'off'],
  DD_KDF_ITERATIONS: ['700000', '800000'],
  DD_BLOB_FALLBACK_WARN_BYTES: ['1MiB', '0'],
  DD_OPERATOR_NAME: ['Acme', ''],
  DD_OPERATOR_PRIVACY_URL: ['https://a.example/p', 'https://b.example/p'],
  DD_OPERATOR_IMPRINT_URL: ['https://a.example/i', 'https://b.example/i'],
  DD_OPERATOR_CONTACT_URL: ['mailto:a@example.org', 'https://b.example/c'],
};

/** A file holding one setting, its value double-quoted as JSON writes it. */
function fileWith(setting: Setting, value: string): string {
  const [group, name] = FILE_KEYS[setting].split('.');
  return settingsFile(`${group}:\n  ${name}: ${JSON.stringify(value)}\n`);
}

describe('the settings file: its keys', () => {
  test('every setting has one key, in one of the groups of INSTALL.md §8', () => {
    const keys = Object.values(FILE_KEYS);
    assert.equal(keys.length, 35);
    assert.equal(new Set(keys).size, keys.length);
    for (const key of keys) {
      assert.match(key, /^(server|limits|expiry|abuse|page|operator)\.[a-z_]+$/);
    }
    assert.deepEqual(Object.keys(ALTERNATIVES).sort(), Object.keys(FILE_KEYS).sort());
  });

  // Each setting from the file means what its variable means, and a variable that is set wins.
  for (const [setting, [inFile, inEnv]] of Object.entries(ALTERNATIVES) as [
    Setting,
    readonly [string, string],
  ][]) {
    test(`${FILE_KEYS[setting]}: as ${setting} would be, which overrides it`, () => {
      const path = fileWith(setting, inFile);
      const fromFile = loadSettings({ DD_CONFIG: path });
      assert.deepEqual(fromFile.config, loadConfig({ [setting]: inFile }));
      assert.notDeepEqual(fromFile.config, loadConfig({}));
      assert.deepEqual(fromFile.file, { path, overridden: [] });

      const both = loadSettings({ DD_CONFIG: path, [setting]: inEnv });
      assert.deepEqual(both.config, loadConfig({ [setting]: inEnv }));
      assert.deepEqual(both.file, { path, overridden: [setting] });
    });
  }

  test('an empty variable overrides the file too', () => {
    const path = settingsFile('operator:\n  name: Acme\nserver:\n  trusted_proxies: [10.0.0.1]\n');
    const c = loadConfig({ DD_CONFIG: path, DD_OPERATOR_NAME: '', DD_TRUSTED_PROXIES: '' });
    assert.equal(c.operator, null);
    assert.deepEqual(c.trustedProxies, []);
  });

  test('the overridden settings are named in the table’s order, and only those in the file', () => {
    const path = settingsFile('page:\n  cover: off\nserver:\n  port: 1\n  host: ::1\n');
    const env = { DD_CONFIG: path, DD_COVER: 'off', DD_HOST: '0.0.0.0', DD_LOG_LEVEL: 'warn' };
    assert.deepEqual(loadSettings(env).file?.overridden, ['DD_HOST', 'DD_COVER']);
  });

  test('without DD_CONFIG, or with it empty, no file is read', () => {
    for (const env of [{}, { DD_CONFIG: '' }, { DD_CONFIG: '  ' }]) {
      const { config, file } = loadSettings(env);
      assert.equal(file, null);
      assert.deepEqual(config, loadConfig({}));
    }
  });
});

describe('the settings file: its values', () => {
  test('values are text: off is off, true isn’t on, and a number is its digits', () => {
    assert.equal(loadConfig({ DD_CONFIG: settingsFile('page:\n  cover: off') }).cover, false);
    assert.equal(loadConfig({ DD_CONFIG: settingsFile("page:\n  cover: 'on'") }).cover, true);
    const path = settingsFile('page:\n  cover: true');
    rejects({ DD_CONFIG: path }, /^page\.cover \(.+:2\): must be on or off$/);
    assert.equal(loadConfig({ DD_CONFIG: settingsFile('server:\n  port: 08080') }).port, 8080);
  });

  test('a list: in brackets, one item per line, or as the variable’s comma-separated text', () => {
    const want = { choicesSeconds: [3600, 86_400], defaultSeconds: 86_400, maxSeconds: 604_800 };
    for (const choices of ['[1h, 1d]', '\n    - 1h\n    - "1d"', '1h,1d', '"1h, 1d"']) {
      const path = settingsFile(`expiry:\n  choices: ${choices}\n`);
      assert.deepEqual(loadConfig({ DD_CONFIG: path }).ttl, want, choices);
    }
    const none = settingsFile('server:\n  trusted_proxies: []\n');
    assert.deepEqual(loadConfig({ DD_CONFIG: none }).trustedProxies, []);
    const blank = settingsFile('server:\n  trusted_proxies:\n');
    assert.deepEqual(loadConfig({ DD_CONFIG: blank }).trustedProxies, []);
  });

  test('an empty group, or a key with no value, is as an empty variable', () => {
    const path = settingsFile('operator:\n  name:\nlimits:\npage:\n');
    const { config, file } = loadSettings({ DD_CONFIG: path });
    assert.equal(config.operator, null);
    assert.deepEqual(file, { path, overridden: [] });
    rejects({ DD_CONFIG: settingsFile('server:\n  port:\n') }, /^server\.port \(.+:2\): must be/);
  });

  test('relative paths resolve against the app’s folder, not the file’s', () => {
    const path = settingsFile('server:\n  data_dir: state\n  web_dir: ../site\n');
    const c = loadConfig({ DD_CONFIG: path }, { home: '/opt/dead-drop', web: null });
    assert.equal(c.dataDir, '/opt/dead-drop/state');
    assert.deepEqual(c.web, { kind: 'folder', dir: '/opt/site' });
  });

  test('a relative DD_CONFIG resolves against the app’s folder too', () => {
    const path = settingsFile('server:\n  port: 9100\n');
    const runtime = { home: dir, web: null };
    const { config, file } = loadSettings({ DD_CONFIG: path.slice(dir.length + 1) }, runtime);
    assert.equal(config.port, 9100);
    assert.equal(file?.path, path);
  });

  test('the single file refuses server.web_dir, as it does DD_WEB_DIR', () => {
    const runtime = { home: '/opt/dead-drop', web: new Map([['index.html', new Uint8Array(1)]]) };
    const path = settingsFile('# web\nserver:\n  web_dir: web/dist\n');
    rejects(
      { DD_CONFIG: path },
      /^server\.web_dir \(.+:3\): the single file serves the page built into it; unset it$/,
      runtime,
    );
  });
});

describe('the settings file: errors say where', () => {
  test('a bad value names its key, the file and the line; a variable overriding it, nothing', () => {
    const path = settingsFile('server:\n  host: ::1\n  port: http\n');
    rejects({ DD_CONFIG: path }, new RegExp(`^server\\.port \\(${path}:3\\): must be an integer`));
    assert.equal(loadConfig({ DD_CONFIG: path, DD_PORT: '9000' }).port, 9000);
    rejects({ DD_CONFIG: path, DD_PORT: 'x' }, /^DD_PORT: must be an integer/);
  });

  test('a contradiction names each setting as it was given', () => {
    const path = settingsFile('limits:\n  max_file_bytes: 3GiB\n');
    rejects(
      { DD_CONFIG: path },
      new RegExp(`^limits\\.max_file_bytes \\(${path}:2\\) exceeds DD_MAX_DROP_BYTES$`),
    );
    const both = settingsFile('expiry:\n  max: 2h\n  choices: [1h, 2h]\n');
    rejects(
      { DD_CONFIG: both, DD_DEFAULT_TTL: '1d' },
      new RegExp(`^DD_DEFAULT_TTL must be one of expiry\\.choices \\(${both}:3\\)$`),
    );
    const cover = settingsFile('page:\n  cover: on\noperator:\n  name: Acme\n');
    rejects(
      { DD_CONFIG: cover },
      new RegExp(
        `^page\\.cover \\(${cover}:2\\) on shows no operator details: unset operator\\.name \\(${cover}:4\\)$`,
      ),
    );
    rejects(
      { DD_CONFIG: cover, DD_OPERATOR_NAME: '', DD_BASE_PATH: '/drop' },
      new RegExp(`^page\\.cover \\(${cover}:2\\) on needs the site’s root: unset DD_BASE_PATH$`),
    );
    rejects(
      { DD_CONFIG: settingsFile('server:\n  base_path: /drop\n'), DD_COVER: 'on' },
      /^DD_COVER=on needs the site’s root: unset server\.base_path \(.+:2\)$/,
    );
  });

  test('unknown keys, as unknown variables are: all of them, with their lines', () => {
    const path = settingsFile(
      'limits:\n  max_file_size: 1GiB\nport: 8080\nextras:\n  x: 1\nserver:\n  hots: a\n',
    );
    rejects(
      { DD_CONFIG: path },
      new RegExp(
        `^unknown setting\\(s\\) in ${path}: limits\\.max_file_size \\(line 2\\), port \\(line 3; server\\.port\\?\\), extras \\(line 4\\), server\\.hots \\(line 7\\) \\(typo\\?\\)$`,
      ),
    );
  });

  test('a value where settings belong, settings where a value does, a list where none may be', () => {
    rejects(
      { DD_CONFIG: settingsFile('server: 8080\n') },
      /^server \(.+:1\): must hold settings \(key: value\)$/,
    );
    rejects(
      { DD_CONFIG: settingsFile('limits:\n  - 1\n') },
      /^limits \(.+:1\): must hold settings/,
    );
    rejects(
      { DD_CONFIG: settingsFile('server:\n  port:\n    number: 1\n') },
      /^server\.port \(.+:2\): must be a value, not settings$/,
    );
    rejects(
      { DD_CONFIG: settingsFile('server:\n  port: [80, 81]\n') },
      /^server\.port \(.+:2\): must be one value, not a list$/,
    );
  });

  test('YAML the reader refuses names the file, the line and the column', () => {
    const path = settingsFile('server:\n  port: &p 8080\n');
    rejects({ DD_CONFIG: path }, new RegExp(`^${path}:2:9: an anchor \\(&\\): none is read$`));
    rejects(
      { DD_CONFIG: settingsFile('a: 1\na: 2\n') },
      /:2:1: "a" again: it is already set on line 1$/,
    );
  });

  test('DD_CONFIG must name a regular file of at most 64 KiB of UTF-8 text', () => {
    const missing = join(dir, 'missing.yaml');
    rejects({ DD_CONFIG: missing }, new RegExp(`^DD_CONFIG: ${missing} doesn't exist$`));
    rejects({ DD_CONFIG: dir }, new RegExp(`^DD_CONFIG: ${dir} isn't a regular file$`));
    const full = `# ${'x'.repeat(SETTINGS_FILE_MAX_BYTES - 3)}\n`;
    assert.equal(Buffer.byteLength(full), SETTINGS_FILE_MAX_BYTES);
    assert.equal(loadSettings({ DD_CONFIG: settingsFile(full) }).config.port, 8080);
    const over = settingsFile(`${full} `);
    rejects({ DD_CONFIG: over }, new RegExp(`^DD_CONFIG: ${over} is larger than 64 KiB$`));
    const latin1 = settingsFile(new Uint8Array([0x61, 0x3a, 0x20, 0xe9, 0x0a]));
    rejects({ DD_CONFIG: latin1 }, new RegExp(`^DD_CONFIG: ${latin1} isn't UTF-8 text$`));
    const bom = settingsFile('﻿server:\n  port: 9002\n');
    assert.equal(loadConfig({ DD_CONFIG: bom }).port, 9002);
  });

  test('a file the server may not read stops startup', {
    skip: process.getuid?.() === 0 && 'root reads any file',
  }, () => {
    const path = settingsFile('server:\n  port: 9000\n');
    chmodSync(path, 0o000);
    rejects(
      { DD_CONFIG: path },
      new RegExp(`^DD_CONFIG: ${path} can't be read: permission denied$`),
    );
  });

  test('a variable that names no setting still stops startup, with a file or without', () => {
    const path = settingsFile('server:\n  port: 9000\n');
    rejects({ DD_CONFIG: path, DD_CONFIGS: 'x' }, /^unknown setting\(s\): DD_CONFIGS \(typo\?\)$/);
  });
});

describe('deploy/dead-drop.example.yaml', () => {
  const text = readFileSync(EXAMPLE, 'utf8');
  /** A line holding a setting, commented out: `  # key: value`. */
  const SETTING = /^( *)# ([a-z_]+:(?: .*)?)$/gm;

  test('holds every setting once, commented out, under its group', () => {
    const found: string[] = [];
    let group = '';
    for (const line of text.split('\n')) {
      const header = /^([a-z]+):$/.exec(line);
      if (header) group = header[1] ?? '';
      const setting = /^ {2}# ([a-z_]+):/.exec(line);
      if (setting) found.push(`${group}.${setting[1]}`);
    }
    assert.deepEqual(found.sort(), Object.values(FILE_KEYS).sort());
  });

  test('loads as it is, to the defaults', () => {
    assert.deepEqual(loadSettings({ DD_CONFIG: EXAMPLE }), {
      config: loadConfig({}),
      file: { path: EXAMPLE, overridden: [] },
    });
  });

  test('with every setting uncommented, it loads to the defaults, and the example operator', () => {
    const path = settingsFile(text.replace(SETTING, '$1$2'));
    const config: Config = loadConfig({ DD_CONFIG: path });
    assert.deepEqual({ ...config, operator: null }, loadConfig({}));
    assert.deepEqual(config.operator, {
      name: 'Example Ltd',
      privacyUrl: 'https://example.org/privacy',
      imprintUrl: 'https://example.org/imprint',
      contactUrl: 'mailto:office@example.org',
    });
  });
});
