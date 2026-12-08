/**
 * Starts a server for the Playwright run (see playwright.config.ts):
 *
 *   node e2e/server.ts <name> <port> [--with-key] [--base-path=/some/path]
 *
 * It empties test-results/e2e-data-<name>, optionally adds an upload key with the real CLI and
 * writes it to test-results/e2e-key-<name>.txt, then runs `serve` (under DD_BASE_PATH if
 * `--base-path` is given) with test-friendly limits (low
 * proof-of-work difficulty, generous per-IP rates: every test shares 127.0.0.1). The server's
 * output goes to test-results/e2e-<name>.log, which specs scan for leaks.
 *
 * With E2E_DOCKER_IMAGE set (`npm run test:e2e:docker`), both the CLI and the server run in that
 * image instead, the way deploy/ runs it: read-only root filesystem, no capabilities, the data
 * dir mounted at /data (as the current user, so specs can read and delete it).
 */
import { spawn, spawnSync } from 'node:child_process';
import { createWriteStream, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const [name, port, ...flags] = process.argv.slice(2);
const basePath = flags.find((f) => f.startsWith('--base-path='))?.slice('--base-path='.length);
if (!name || !port || !/^[a-z0-9-]+$/.test(name) || !/^\d+$/.test(port)) {
  console.error('usage: node e2e/server.ts <name> <port> [--with-key] [--base-path=/some/path]');
  process.exit(2);
}
const image = process.env.E2E_DOCKER_IMAGE;

const results = resolve(root, 'test-results');
const dataDir = resolve(results, `e2e-data-${name}`);
rmSync(dataDir, { recursive: true, force: true });
mkdirSync(dataDir, { recursive: true });

/** Test-friendly limits, for the server and the CLI alike. */
const settings: Record<string, string> = {
  DD_POW_DIFFICULTY: '12',
  DD_SESSIONS_PER_IP_HOUR: '100000',
  DD_UPLOADS_PER_IP_HOUR: '100000',
  DD_ACTIVE_UPLOADS_PER_IP: '1000',
  // Small, so a 5 MiB file on the Blob download path shows the large-file warning.
  DD_BLOB_FALLBACK_WARN_BYTES: '4MiB',
  ...(basePath !== undefined && { DD_BASE_PATH: basePath }),
};

/** The command that runs `dead-drop <args>`: here, or in the image. */
function deadDrop(
  args: readonly string[],
  dockerFlags: readonly string[] = [],
): [string, string[]] {
  if (!image) return [process.execPath, ['server/cli.ts', ...args]];
  return [
    'docker',
    [
      'run',
      '--rm',
      '--read-only',
      '--cap-drop=ALL',
      '--security-opt=no-new-privileges',
      `--user=${process.getuid?.() ?? 1000}:${process.getgid?.() ?? 1000}`,
      `--volume=${dataDir}:/data`,
      ...Object.entries(settings).map(([key, value]) => `--env=${key}=${value}`),
      ...dockerFlags,
      image,
      ...args,
    ],
  ];
}

const env: NodeJS.ProcessEnv = {
  ...process.env,
  DD_HOST: '127.0.0.1',
  DD_PORT: port,
  DD_DATA_DIR: dataDir,
  ...settings,
};

const keyFile = resolve(results, `e2e-key-${name}.txt`);
rmSync(keyFile, { force: true });
if (flags.includes('--with-key')) {
  const [command, args] = deadDrop(['keys', 'add', 'e2e']);
  const added = spawnSync(command, args, { cwd: root, env, encoding: 'utf8' });
  const key = added.stdout.trim();
  if (added.status !== 0 || !key.startsWith('ddk_')) {
    console.error(`could not add an upload key:\n${added.stderr}`);
    process.exit(1);
  }
  writeFileSync(keyFile, key);
}

const container = `dead-drop-e2e-${name}`;
// A container left over from a run that was killed would hold the port.
if (image) spawnSync('docker', ['rm', '--force', container], { stdio: 'ignore' });
const [command, args] = deadDrop(
  ['serve'],
  [`--name=${container}`, `--publish=127.0.0.1:${port}:8080`],
);
const log = createWriteStream(resolve(results, `e2e-${name}.log`));
// `docker run` passes SIGTERM on to the container, so stopping works the same in both modes.
const server = spawn(command, args, { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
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
