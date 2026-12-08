/**
 * Starts a server for the Playwright run (see playwright.config.ts):
 *
 *   node e2e/server.ts <name> <port> [--with-key]
 *
 * It empties test-results/e2e-data-<name>, optionally adds an upload key with the real CLI and
 * writes it to test-results/e2e-key-<name>.txt, then runs `serve` with test-friendly limits (low
 * proof-of-work difficulty, generous per-IP rates: every test shares 127.0.0.1). The server's
 * output goes to test-results/e2e-<name>.log, which specs scan for leaks.
 */
import { spawn, spawnSync } from 'node:child_process';
import { createWriteStream, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const [name, port, ...flags] = process.argv.slice(2);
if (!name || !port || !/^[a-z0-9-]+$/.test(name) || !/^\d+$/.test(port)) {
  console.error('usage: node e2e/server.ts <name> <port> [--with-key]');
  process.exit(2);
}

const results = resolve(root, 'test-results');
const dataDir = resolve(results, `e2e-data-${name}`);
rmSync(dataDir, { recursive: true, force: true });
mkdirSync(dataDir, { recursive: true });

const env: NodeJS.ProcessEnv = {
  ...process.env,
  DD_HOST: '127.0.0.1',
  DD_PORT: port,
  DD_DATA_DIR: dataDir,
  DD_POW_DIFFICULTY: '12',
  DD_SESSIONS_PER_IP_HOUR: '100000',
  DD_UPLOADS_PER_IP_HOUR: '100000',
  DD_ACTIVE_UPLOADS_PER_IP: '1000',
  // Small, so a 5 MiB file on the Blob download path shows the large-file warning.
  DD_BLOB_FALLBACK_WARN_BYTES: '4MiB',
};

const keyFile = resolve(results, `e2e-key-${name}.txt`);
rmSync(keyFile, { force: true });
if (flags.includes('--with-key')) {
  const added = spawnSync(process.execPath, ['server/cli.ts', 'keys', 'add', 'e2e'], {
    cwd: root,
    env,
    encoding: 'utf8',
  });
  const key = added.stdout.trim();
  if (added.status !== 0 || !key.startsWith('ddk_')) {
    console.error(`could not add an upload key:\n${added.stderr}`);
    process.exit(1);
  }
  writeFileSync(keyFile, key);
}

const log = createWriteStream(resolve(results, `e2e-${name}.log`));
const server = spawn(process.execPath, ['server/cli.ts', 'serve'], {
  cwd: root,
  env,
  stdio: ['ignore', 'pipe', 'pipe'],
});
server.stdout.pipe(log);
server.stderr.pipe(log);
server.stderr.pipe(process.stderr);

const stop = (): void => {
  server.kill('SIGTERM');
};
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
server.once('exit', (code, signal) => {
  log.end();
  process.exitCode = signal ? 0 : (code ?? 1);
});
