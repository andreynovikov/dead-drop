/**
 * The settings file (M18) in the real process: `serve` and `keys` read the file DD_CONFIG names,
 * the variables override it, and the startup log names the file and the overridden variables but
 * never a value.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { runKeysCommand } from '../../server/keys-cli.ts';
import { HEALTH_PATH, type PublicConfig, ROUTES } from '../../shared/contract.ts';
import { readKeys } from '../helpers/cli.ts';
import { rawRequest } from '../helpers/server.ts';

const CLI = resolve(import.meta.dirname, '../../server/cli.ts');
const BASE = '/tools/drop';

describe('serve with a settings file', () => {
  let dir = '';
  let file = '';
  let child: ReturnType<typeof spawn> | undefined;
  let stdout = '';
  let stderr = '';
  let url = '';

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), 'dead-drop-settings-'));
    file = join(dir, 'config.yaml');
    // The port and the log level are the file's, and the variables override both.
    await writeFile(
      file,
      [
        'server:',
        '  port: 4999',
        `  base_path: ${BASE}`,
        '  log_level: debug',
        'expiry:',
        '  choices: [1h, 2h]',
        '  default: 2h',
        '  max: 2h',
        'abuse:',
        '  pow_difficulty: 8',
        'page:',
        '  kdf_iterations: 100000',
        '',
      ].join('\n'),
    );
    child = spawn(process.execPath, [CLI, 'serve'], {
      env: {
        PATH: process.env.PATH,
        DD_CONFIG: file,
        DD_HOST: '127.0.0.1',
        DD_PORT: '0',
        DD_LOG_LEVEL: 'info',
        DD_DATA_DIR: join(dir, 'data'),
        DD_WEB_DIR: join(dir, 'web'),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout?.on('data', (d: Buffer) => {
      stdout += d.toString();
    });
    child.stderr?.on('data', (d: Buffer) => {
      stderr += d.toString();
    });
    for (let waited = 0; !stdout.includes('"server.started"'); waited += 20) {
      if (waited > 10_000 || child.exitCode !== null) {
        assert.fail(`the server didn't start:\n${stdout}${stderr}`);
      }
      await sleep(20);
    }
    url = new URL(String(events().find((e) => e.event === 'server.started')?.url)).origin;
  });

  after(async () => {
    child?.kill('SIGTERM');
    await rm(dir, { recursive: true, force: true });
  });

  const events = (): Record<string, unknown>[] =>
    stdout
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => JSON.parse(line) as Record<string, unknown>);

  test('the file’s settings apply: its base path and its expiry choices', async () => {
    const res = await fetch(`${url}${BASE}${ROUTES.config}`);
    assert.equal(res.status, 200);
    const config = (await res.json()) as PublicConfig;
    assert.deepEqual(config.limits.ttlChoicesSeconds, [3600, 7200]);
    assert.equal(config.limits.defaultTtlSeconds, 7200);
    assert.equal((await fetch(`${url}${ROUTES.config}`)).status, 404);
  });

  test('the startup log names the file and the overridden variables, never a value', () => {
    const loaded = events().filter((e) => e.event === 'config.loaded');
    assert.equal(loaded.length, 1);
    const { t, ...rest } = loaded[0] ?? {};
    assert.equal(typeof t, 'string');
    assert.deepEqual(rest, {
      level: 'info',
      event: 'config.loaded',
      file,
      overridden: 'DD_PORT, DD_LOG_LEVEL',
    });
    // The variable's log level won: nothing at debug.
    assert.ok(events().every((e) => e.level !== 'debug'));
    assert.ok(!stdout.includes('4999'));
    assert.equal(stderr, '');
  });

  test('the root’s /healthz answers the machine itself, and nobody behind a proxy', async () => {
    const local = await rawRequest(url, 'GET', HEALTH_PATH);
    assert.equal(local.status, 200);
    assert.equal((JSON.parse(local.body) as { ok: boolean }).ok, true);
    const proxied = await rawRequest(url, 'GET', HEALTH_PATH, { 'x-real-ip': '203.0.113.9' });
    assert.equal(proxied.status, 404);
    assert.doesNotMatch(proxied.body, /"ok"/);
  });
});

describe('keys with a settings file', () => {
  let dir = '';
  before(async () => {
    dir = await mkdtemp(join(tmpdir(), 'dead-drop-settings-keys-'));
  });
  after(() => rm(dir, { recursive: true, force: true }));

  test('`keys add` uses the file’s data directory and quota defaults', async () => {
    const data = join(dir, 'data');
    const file = join(dir, 'config.yaml');
    await writeFile(
      file,
      `server:\n  data_dir: ${data}\nlimits:\n  key_daily_bytes: 3GiB\n  key_live_files: 7\n`,
    );
    let out = '';
    let err = '';
    const code = await runKeysCommand(['add', 'alice'], {
      env: { DD_CONFIG: file },
      stdout: (text) => {
        out += String(text);
      },
      stderr: (text) => {
        err += text;
      },
      now: Date.now,
    });
    assert.equal(code, 0, err);
    assert.match(out, /^ddk_/);
    assert.match(err, /quotas: {2}3 GiB per 24 h, 5 GiB and 7 files stored at once/);
    const keys = await readKeys(data);
    assert.deepEqual(
      keys.keys.map((k) => k.label),
      ['alice'],
    );
  });

  test('a broken file stops the CLI too, saying where', async () => {
    const file = join(dir, 'broken.yaml');
    await writeFile(file, 'limits:\n  key_live_files: none\n');
    let err = '';
    const code = await runKeysCommand(['list'], {
      env: { DD_CONFIG: file },
      stdout: () => undefined,
      stderr: (text) => {
        err += text;
      },
      now: Date.now,
    });
    assert.notEqual(code, 0);
    assert.match(err, new RegExp(`limits\\.key_live_files \\(${file}:2\\): must be an integer`));
  });
});
