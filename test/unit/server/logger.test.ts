/**
 * fatalText (review L11): what the process prints when it dies keeps the error's message and stack,
 * but no path under drops/, whose folders are named by drop keys.
 */
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DROPS_DIR } from '../../../server/domain/instance.ts';
import { fatalText } from '../../../server/lib/logger.ts';
import { newDropKey } from '../../helpers/fixtures.ts';

async function failure(call: () => Promise<unknown>): Promise<unknown> {
  try {
    await call();
  } catch (err) {
    return err;
  }
  throw new Error('expected a failure');
}

test('real fs errors keep their code, syscall and stack, but no drop key or file name', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'dead-drop-fatal-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dropKey = newDropKey();
  const from = join(dir, DROPS_DIR, dropKey, 'secret-file-id.json');
  const to = join(dir, DROPS_DIR, newDropKey(), 'other.json');

  const scandir = fatalText(await failure(() => readdir(join(dir, DROPS_DIR, dropKey))));
  assert.match(
    scandir,
    /^Error: ENOENT: no such file or directory, scandir '.+\/drops\/…'\n {4}at /,
  );
  assert.ok(scandir.includes(dir), 'the data folder itself is fine to print');

  const renamed = fatalText(await failure(() => rename(from, to)));
  assert.match(
    renamed,
    /^Error: ENOENT: no such file or directory, rename '.+\/drops\/…' -> '.+\/drops\/…'/,
  );
  for (const text of [scandir, renamed]) {
    assert.ok(!text.includes(dropKey));
    assert.ok(!/secret-file-id|other\.json/.test(text));
  }
});

test('any text that names a path under drops/ is cut there, whatever surrounds it', () => {
  const key = newDropKey();
  const cases: [unknown, string][] = [
    [`EIO at /srv/data/drops/${key}/x.bin`, 'EIO at /srv/data/drops/…'],
    [`"drops/${key}"`, '"drops/…"'],
    [`C:\\data\\drops\\${key}\\x.json`, 'C:\\data\\drops/…'],
    [`\`/d/drops/${key}\` and /d/drops/${key}/y`, '`/d/drops/…` and /d/drops/…'],
    ['no paths here', 'no paths here'],
    ['/srv/airdrops/x is not ours', '/srv/airdrops/x is not ours'],
  ];
  for (const [input, expected] of cases) assert.equal(fatalText(input), expected);

  const noStack = new TypeError(`bad /d/drops/${key}`);
  noStack.stack = undefined;
  assert.equal(fatalText(noStack), 'TypeError: bad /d/drops/…');
  assert.equal(fatalText({ toString: () => `drops/${key}` }), 'drops/…');
});
