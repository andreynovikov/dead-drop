/**
 * What the real process prints when it dies (review L11): the error and its stack, but never a path
 * under drops/, whose folders are named by drop keys. Node's fs errors carry their path, and Node's
 * own report of an uncaught error also prints the error's `path` property.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { DROPS_DIR } from '../../server/domain/instance.ts';
import { newDropKey, writeInstanceFile } from '../helpers/fixtures.ts';

const CLI = resolve(import.meta.dirname, '../../server/cli.ts');

/** Throws (or rejects with) an fs-like error naming FATAL_TEST_PATH when sent SIGUSR2. */
const PRELOAD = `
process.on('SIGUSR2', () => {
  const path = process.env.FATAL_TEST_PATH;
  const err = Object.assign(new Error(\`EIO: i/o error, read '\${path}'\`), {
    errno: -5, code: 'EIO', syscall: 'read', path,
  });
  if (process.env.FATAL_TEST_MODE === 'reject') void Promise.reject(err);
  else throw err;
});
`;

function serve(dataDir: string, nodeArgs: readonly string[] = [], env: NodeJS.ProcessEnv = {}) {
  const child = spawn(process.execPath, [...nodeArgs, CLI, 'serve'], {
    env: {
      PATH: process.env.PATH,
      DD_HOST: '127.0.0.1',
      DD_PORT: '0',
      DD_DATA_DIR: dataDir,
      DD_WEB_DIR: join(dataDir, 'web'),
      DD_KDF_ITERATIONS: '100000',
      DD_POW_DIFFICULTY: '8',
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d: Buffer) => {
    stdout += d.toString();
  });
  child.stderr.on('data', (d: Buffer) => {
    stderr += d.toString();
  });
  const exited = new Promise<number | null>((done) => child.once('exit', (code) => done(code)));
  return { child, exited, stdout: () => stdout, stderr: () => stderr };
}

test('a drop folder the server cannot read stops it at startup without naming the folder', {
  skip: process.getuid?.() === 0 && 'root reads any folder',
}, async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'dead-drop-fatal-'));
  const dropKey = newDropKey();
  const folder = join(dataDir, DROPS_DIR, dropKey);
  t.after(async () => {
    await chmod(folder, 0o700);
    await rm(dataDir, { recursive: true, force: true });
  });
  await writeInstanceFile(dataDir);
  await mkdir(folder, { recursive: true });
  await chmod(folder, 0o000);

  const run = serve(dataDir);
  assert.equal(await run.exited, 1);
  assert.match(
    run.stderr(),
    /^Fatal: Error: EACCES: permission denied, scandir '.+\/drops\/…'\n {4}at /,
  );
  assert.ok(!(run.stdout() + run.stderr()).includes(dropKey));
});

for (const mode of ['throw', 'reject'] as const) {
  test(`an error the running server doesn't catch (${mode}) is printed without its path`, async (t) => {
    const dataDir = await mkdtemp(join(tmpdir(), 'dead-drop-fatal-'));
    t.after(() => rm(dataDir, { recursive: true, force: true }));
    const preload = join(dataDir, 'preload.mjs');
    await writeFile(preload, PRELOAD);
    const dropKey = newDropKey();
    const run = serve(dataDir, ['--import', pathToFileURL(preload).href], {
      FATAL_TEST_MODE: mode,
      FATAL_TEST_PATH: join(dataDir, DROPS_DIR, dropKey, 'file-id.bin'),
    });

    for (let waited = 0; !run.stdout().includes('"server.started"'); waited += 20) {
      if (waited > 10_000) {
        run.child.kill();
        assert.fail(`the server didn't start:\n${run.stdout()}${run.stderr()}`);
      }
      await sleep(20);
    }
    run.child.kill('SIGUSR2');
    assert.equal(await run.exited, 1);
    assert.match(run.stderr(), /^Fatal: Error: EIO: i\/o error, read '.+\/drops\/…'\n {4}at /);
    assert.ok(!(run.stdout() + run.stderr()).includes(dropKey));
  });
}
