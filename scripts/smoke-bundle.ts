/**
 * Runs the built single file (dist/dead-drop.mjs, from `npm run build:bundle`) as a server would:
 * copied alone into a temporary folder outside the checkout, and started from another folder. Part
 * of `npm run test:e2e:bundle`, before the Playwright suite runs against the same file. The page
 * check (scripts/check-page.ts) runs against it with the lists built beside it, in both modes.
 *
 *   node scripts/smoke-bundle.ts
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { access, chmod, copyFile, mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { checkPage, LIST_NAMES, type Mode, networkRequests } from './check-page.ts';

const root = resolve(import.meta.dirname, '..');
const built = resolve(root, 'dist/dead-drop.mjs');
const webDist = resolve(root, 'web/dist');
const pkg = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8')) as {
  version: string;
};

const step = (text: string) => console.log(`smoke-bundle: ${text}`);

/** The page check against `url`, with the list built beside the file; asserts a pass. */
async function pageCheck(url: string, mode: Mode, cookie?: string): Promise<void> {
  const name = LIST_NAMES[mode];
  const text = await readFile(resolve(root, 'dist', name), 'utf8');
  assert.match(text, /^([0-9a-f]{64} {2}\S+\n)+$/, `${name} is in sha256sum format`);
  const report: string[] = [];
  const net = networkRequests();
  try {
    const status = await checkPage({
      url,
      list: { text, name },
      ...(cookie !== undefined && { cookie }),
      request: net.request,
      print: (line) => report.push(line),
    });
    assert.equal(status, 0, report.join('\n'));
    assert.ok(!report.some((line) => line.startsWith('skip')), report.join('\n'));
  } finally {
    net.close();
  }
}

// What the build promises: an executable file, and its checksum beside it.
assert.equal((await stat(built)).mode & 0o777, 0o755, 'the bundle is executable');
const sha256 = createHash('sha256')
  .update(await readFile(built))
  .digest('hex');
assert.equal(await readFile(`${built}.sha256`, 'utf8'), `${sha256}  dead-drop.mjs\n`);

const home = await mkdtemp(join(tmpdir(), 'dead-drop-bundle-'));
const elsewhere = await mkdtemp(join(tmpdir(), 'dead-drop-cwd-'));
const bundle = join(home, 'dead-drop.mjs');
await copyFile(built, bundle);
await chmod(bundle, 0o755);

/** The caller's environment without its DD_* settings, plus `extra`. */
function envWith(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith('DD_')),
  );
  return { ...env, ...extra };
}

function run(
  args: readonly string[],
  extra: Record<string, string> = {},
  nodeFlags: string[] = [],
) {
  return spawnSync(process.execPath, [...nodeFlags, bundle, ...args], {
    cwd: elsewhere,
    env: envWith(extra),
    encoding: 'utf8',
  });
}

try {
  step('help, through its #! line');
  const help = spawnSync(bundle, ['help'], { cwd: elsewhere, env: envWith(), encoding: 'utf8' });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /^Usage: dead-drop <command>/);

  step('keys add and keys list: the default data folder is the one beside the file');
  const added = run(['keys', 'add', 'smoke']);
  assert.equal(added.status, 0, added.stderr);
  assert.match(added.stdout.trim(), /^ddk_[A-Za-z0-9_-]+$/);
  await access(join(home, 'data', 'keys.json'));
  assert.deepEqual(await readdir(elsewhere), [], 'nothing written where it was started');
  const listed = run(['keys', 'list']);
  assert.equal(listed.status, 0, listed.stderr);
  assert.match(listed.stdout, /smoke/);

  step('DD_WEB_DIR is refused: the file serves its own page');
  const webDir = run(['serve'], { DD_WEB_DIR: webDist });
  assert.equal(webDir.status, 1);
  assert.match(webDir.stderr, /^Configuration error: DD_WEB_DIR: /);

  step('an older Node is refused before anything runs');
  const oldNode =
    'data:text/javascript,Object.defineProperty(process,"versions",{value:{...process.versions,node:"22.12.0"}})';
  for (const args of [['serve'], ['keys', 'list'], ['help']]) {
    const refused = run(args, {}, ['--import', oldNode]);
    assert.equal(refused.status, 1, args.join(' '));
    assert.equal(refused.stdout, '');
    assert.equal(refused.stderr, 'Dead Drop needs Node.js 24 or later; this is Node.js 22.12.0.\n');
  }

  step('serve: /healthz, every file of the page, revalidation, and a clean stop on SIGTERM');
  const server = spawn(process.execPath, [bundle, 'serve'], {
    cwd: elsewhere,
    env: envWith({ DD_PORT: '0' }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const logLines: string[] = [];
  let stderr = '';
  server.stderr.setEncoding('utf8').on('data', (text: string) => {
    stderr += text;
  });
  const lines = createInterface({ input: server.stdout });
  const drained = once(lines, 'close');
  const exited = once(server, 'exit');
  const url = await new Promise<string>((resolve, reject) => {
    lines.on('line', (line) => {
      logLines.push(line);
      const entry = JSON.parse(line) as { event?: string; url?: string; version?: string };
      if (entry.event === 'server.started') {
        assert.equal(entry.version, pkg.version);
        resolve(entry.url ?? '');
      }
    });
    exited.then(() => reject(new Error(`the server stopped before it started: ${stderr}`)));
  });
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/$/);

  const health = await fetch(new URL('healthz', url));
  assert.deepEqual(await health.json(), { ok: true, version: pkg.version });
  for (const entry of await readdir(webDist, { withFileTypes: true })) {
    const { name } = entry;
    if (entry.isDirectory()) {
      // The cover's files (M13) are served at the root in cover mode, and nowhere else.
      assert.equal(name, 'cover', `web/dist/${name}/`);
      for (const file of await readdir(join(webDist, name))) {
        assert.equal((await fetch(new URL(`${name}/${file}`, url))).status, 404, `${name}/${file}`);
      }
      continue;
    }
    const res = await fetch(new URL(name, url));
    assert.equal(res.status, 200, name);
    const body = Buffer.from(await res.arrayBuffer());
    assert.ok(body.equals(await readFile(join(webDist, name))), `${name} as built`);
    const again = await fetch(new URL(name, url), {
      headers: { 'If-None-Match': res.headers.get('etag') ?? '' },
    });
    assert.equal(again.status, 304, name);
  }
  const page = await fetch(url);
  assert.equal(page.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.ok(
    Buffer.from(await page.arrayBuffer()).equals(await readFile(join(webDist, 'index.html'))),
  );
  assert.equal((await fetch(new URL('package.json', url))).status, 404);

  step('the page check passes, with the page list built beside the file');
  await pageCheck(url, 'page');

  server.kill('SIGTERM');
  const [code] = await exited;
  await drained;
  assert.equal(code, 0, `exit code; stderr: ${stderr}`);
  assert.equal(stderr, '');
  assert.ok(logLines.some((line) => line.includes('"event":"server.stopped"')));
  const levels = logLines.map((line) => (JSON.parse(line) as { level: string }).level);
  assert.deepEqual(
    levels.filter((level) => level === 'warn' || level === 'error'),
    [],
    'no warnings or errors',
  );
  step('cover mode: the page check passes, with the cover list and the cover cookie');
  const cover = spawn(process.execPath, [bundle, 'serve'], {
    cwd: elsewhere,
    env: envWith({ DD_PORT: '0', DD_COVER: 'on' }),
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const coverExited = once(cover, 'exit');
  try {
    const coverUrl = await new Promise<string>((resolve, reject) => {
      createInterface({ input: cover.stdout }).on('line', (line) => {
        const entry = JSON.parse(line) as { event?: string; url?: string };
        if (entry.event === 'server.started') resolve(entry.url ?? '');
      });
      coverExited.then(() => reject(new Error('the cover-mode server stopped before it started')));
    });
    // A valid key check sets the cover cookie (M13), as it does for a browser.
    const check = await fetch(new URL('account', coverUrl), {
      method: 'POST',
      headers: { 'x-api-key': added.stdout.trim(), origin: new URL(coverUrl).origin },
    });
    assert.equal(check.status, 200);
    const cookie = check.headers.get('set-cookie')?.split(';')[0];
    assert.match(cookie ?? '', /^sid=/);
    await pageCheck(coverUrl, 'cover', cookie);
  } finally {
    cover.kill('SIGTERM');
    await coverExited;
  }

  step(`all good (SHA-256 ${sha256})`);
} finally {
  await rm(home, { recursive: true, force: true });
  await rm(elsewhere, { recursive: true, force: true });
}
