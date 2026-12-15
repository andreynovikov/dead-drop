/**
 * Starts a server for the Playwright run (see playwright.config.ts):
 *
 *   node e2e/server.ts <name> <port> [--with-key] [--base-path=/some/path] [--cover] [--operator]
 *
 * It empties test-results/e2e-data-<name>, optionally adds an upload key with the real CLI and
 * writes it to test-results/e2e-key-<name>.txt (and a second, drawn as a picture by
 * `keys add --picture`, to e2e-key-<name>.png and its text to e2e-key-<name>-picture.txt),
 * then runs `serve` (under DD_BASE_PATH if
 * `--base-path` is given, in cover mode, DD_COVER=on, if `--cover` is, with the operator's details of
 * e2e/env.ts, DD_OPERATOR_*, if `--operator` is) with test-friendly limits (low
 * proof-of-work difficulty, generous per-IP rates: every test shares 127.0.0.1; a free-space floor
 * of 1 GiB). The server's
 * output goes to test-results/e2e-<name>.log, which specs scan for leaks.
 *
 * With E2E_BUNDLE=1 (`npm run test:e2e:bundle`), both the CLI and the server run from the single
 * file dist/dead-drop.mjs (M10) instead of the source: the page it serves is the one built into it.
 *
 * With E2E_DOCKER_IMAGE set (`npm run test:e2e:docker`), both the CLI and the server run in that
 * image instead, the way deploy/ runs it: read-only root filesystem, no capabilities, the data
 * dir mounted at /data (as the current user, so specs can read and delete it).
 *
 * With E2E_NGINX=1 as well (`npm run test:e2e:nginx`), an nginx container with the shipped config
 * (e2e/nginx-config.ts) shares the server container's network namespace, as nginx and the app
 * share a host in deploy/: it reaches the app on 127.0.0.1:8080, and the server's container
 * publishes nginx's HTTPS port (with the certificate in test-results/e2e-nginx-tls) instead of
 * the app's. nginx's output goes to test-results/e2e-<name>-nginx.log. (No Docker network of
 * its own: a new bridge changes the host's addresses, and Chromium fails requests in flight.)
 */
import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import { createWriteStream, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { acmeWebrootPath, EDGE_HTTP_PORT, OPERATOR, TLS_DIR } from './env.ts';
import { writeNginxConfig } from './nginx-config.ts';

const root = resolve(import.meta.dirname, '..');
const [name, port, ...flags] = process.argv.slice(2);
const basePath = flags.find((f) => f.startsWith('--base-path='))?.slice('--base-path='.length);
if (!name || !port || !/^[a-z0-9-]+$/.test(name) || !/^\d+$/.test(port)) {
  console.error(
    'usage: node e2e/server.ts <name> <port> [--with-key] [--base-path=/some/path] [--cover] [--operator]',
  );
  process.exit(2);
}
const image = process.env.E2E_DOCKER_IMAGE;
const nginx = process.env.E2E_NGINX === '1';
const bundle = process.env.E2E_BUNDLE === '1';
if (bundle && image) {
  console.error('E2E_BUNDLE and E2E_DOCKER_IMAGE are separate modes; set one of them');
  process.exit(2);
}
if (nginx && !image) {
  console.error('E2E_NGINX needs E2E_DOCKER_IMAGE (npm run test:e2e:nginx sets both)');
  process.exit(2);
}
/** nginx 1.31.10 (nginx:alpine), pinned by digest. */
const NGINX_IMAGE =
  process.env.E2E_NGINX_IMAGE ??
  'nginx:alpine@sha256:7fc0fb4af7bf006aeb31aea88069976060f8f0a0a86b667126742cc17f4e31ae';

const results = resolve(root, 'test-results');
const dataDir = resolve(results, `e2e-data-${name}`);
rmSync(dataDir, { recursive: true, force: true });
mkdirSync(dataDir, { recursive: true });

/** Test-friendly limits, for the server and the CLI alike. */
const settings: Record<string, string> = {
  DD_POW_DIFFICULTY: '12',
  DD_SESSIONS_PER_IP_HOUR: '100000',
  // Every spec opens new drops; a surge would make the PoW's cost depend on the order of tests.
  DD_EMPTY_OPENS_PER_HOUR: '100000',
  DD_UPLOADS_PER_IP_HOUR: '100000',
  DD_ACTIVE_UPLOADS_PER_IP: '1000',
  // Small, so a 5 MiB file on the Blob download path shows the large-file warning.
  DD_BLOB_FALLBACK_WARN_BYTES: '4MiB',
  // A small free-space floor: the default (max(5 GiB, 10 %)) refuses every upload on a developer's
  // nearly full disk, and no spec tests it (test/integration/quotas.test.ts does, on a stub).
  DD_MIN_FREE_BYTES: '1GiB',
  DD_MIN_FREE_PERCENT: '0',
  ...(basePath !== undefined && { DD_BASE_PATH: basePath }),
  ...(flags.includes('--cover') && { DD_COVER: 'on' }),
  ...(flags.includes('--operator') && {
    DD_OPERATOR_NAME: OPERATOR.name,
    DD_OPERATOR_PRIVACY_URL: OPERATOR.privacyUrl,
    DD_OPERATOR_IMPRINT_URL: OPERATOR.imprintUrl,
    DD_OPERATOR_CONTACT_URL: OPERATOR.contactUrl,
  }),
};

/** The command that runs `dead-drop <args>`: here, or in the image. */
function deadDrop(
  args: readonly string[],
  dockerFlags: readonly string[] = [],
): [string, string[]] {
  if (bundle) return [process.execPath, [resolve(root, 'dist/dead-drop.mjs'), ...args]];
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
const pictureFile = resolve(results, `e2e-key-${name}.png`);
const pictureKeyFile = resolve(results, `e2e-key-${name}-picture.txt`);
for (const file of [keyFile, pictureFile, pictureKeyFile]) rmSync(file, { force: true });
if (flags.includes('--with-key')) {
  const [command, args] = deadDrop(['keys', 'add', 'e2e']);
  const added = spawnSync(command, args, { cwd: root, env, encoding: 'utf8' });
  const key = added.stdout.trim();
  if (added.status !== 0 || !key.startsWith('ddk_')) {
    console.error(`could not add an upload key:\n${added.stderr}`);
    process.exit(1);
  }
  writeFileSync(keyFile, key);

  // A second key, drawn as a picture (M12): the PNG from stdout, the key's text from stderr.
  const [pictureCommand, pictureArgs] = deadDrop(['keys', 'add', 'e2e-picture', '--picture']);
  const drawn = spawnSync(pictureCommand, pictureArgs, { cwd: root, env });
  const pictureKey = drawn.stderr.toString('utf8').trimEnd().split('\n').at(-1) ?? '';
  if (drawn.status !== 0 || !pictureKey.startsWith('ddk_')) {
    console.error(`could not add an upload key picture:\n${drawn.stderr.toString('utf8')}`);
    process.exit(1);
  }
  writeFileSync(pictureFile, drawn.stdout);
  writeFileSync(pictureKeyFile, pictureKey);
}

const container = `dead-drop-e2e-${name}`;
const proxy = `${container}-nginx`;
const edge = name === 'edge';
const docker = (...args: string[]) => spawnSync('docker', args, { encoding: 'utf8' });
// Containers left over from a run that was killed would hold the port.
if (image) docker('rm', '--force', container, proxy);
/** Where nginx listens for HTTPS: 443 with the site config, `port` with the path configs. */
const httpsPort = basePath === undefined ? 443 : Number(port);
const published = nginx
  ? [
      `--publish=127.0.0.1:${port}:${httpsPort}`,
      ...(edge ? [`--publish=127.0.0.1:${EDGE_HTTP_PORT}:80`] : []),
    ]
  : [`--publish=127.0.0.1:${port}:8080`];
const [command, args] = deadDrop(['serve'], [`--name=${container}`, ...published]);
// `docker run` passes SIGTERM on to the container, so stopping works the same in both modes.
const children: ChildProcess[] = [];
const run = (
  logName: string,
  command: string,
  args: readonly string[],
  { echo = true } = {},
): ChildProcess => {
  const log = createWriteStream(resolve(results, `${logName}.log`));
  const child = spawn(command, args, { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout?.pipe(log);
  child.stderr?.pipe(log);
  if (echo) child.stderr?.pipe(process.stderr);
  child.once('exit', () => log.end());
  children.push(child);
  return child;
};
const server = run(`e2e-${name}`, command, args);

let stopping = false;
/**
 * Once: Playwright signals the whole process group too, and `docker run` gives up waiting for its
 * container on a third signal ("got 3 SIGTERM/SIGINTs, forcefully exiting").
 */
const stop = (): void => {
  if (stopping) return;
  stopping = true;
  for (const child of children) child.kill('SIGTERM');
};
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
server.once('exit', (code, signal) => {
  process.exitCode = signal || stopping ? 0 : (code ?? 1);
  stop();
});

if (nginx) await startNginx();

/** Starts nginx in front of the server, once the server's container (and so its network) is up. */
async function startNginx(): Promise<void> {
  for (let tries = 0; ; tries++) {
    if (stopping) return;
    const state = docker('inspect', '--format={{.State.Running}}', container);
    if (state.stdout.trim() === 'true') break;
    if (tries === 300) {
      console.error(`${container} did not start`);
      stop();
      return;
    }
    await sleep(100);
  }
  const confDir = resolve(results, `e2e-nginx-${name}`, 'conf.d');
  writeNginxConfig(confDir, { basePath, port: httpsPort, shipped: edge });
  if (edge) {
    // A file as certbot's webroot method leaves it, for the port 80 test in e2e/nginx.spec.ts.
    const challenges = resolve(acmeWebrootPath(), '.well-known', 'acme-challenge');
    mkdirSync(challenges, { recursive: true });
    writeFileSync(resolve(challenges, 'e2e-token'), 'e2e-token.thumbprint');
  }
  if (stopping) return;
  const nginxProcess = run(
    `e2e-${name}-nginx`,
    'docker',
    [
      'run',
      '--rm',
      `--name=${proxy}`,
      `--network=container:${container}`,
      `--volume=${confDir}:/etc/nginx/conf.d:ro`,
      `--volume=${TLS_DIR}:/certs:ro`,
      ...(edge ? [`--volume=${acmeWebrootPath()}:/var/www/letsencrypt:ro`] : []),
      '--env=NGINX_ENTRYPOINT_QUIET_LOGS=1',
      NGINX_IMAGE,
    ],
    { echo: false },
  );
  nginxProcess.once('exit', (code, signal) => {
    if (!stopping) {
      console.error(`nginx stopped (${signal ?? code}): see test-results/e2e-${name}-nginx.log`);
      process.exitCode = 1;
    }
    stop();
  });
}
