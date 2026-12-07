import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';
import {
  readJsonFile,
  removeFile,
  TEMP_MARKER,
  writeFileAtomic,
} from '../../../server/lib/atomic-fs.ts';

describe('atomic-fs', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'dead-drop-fs-'));
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  test('writeFileAtomic writes, replaces, defaults to 0600 and leaves no temp files', async () => {
    const path = join(dir, 'a.json');
    await writeFileAtomic(path, '{"v":1}');
    await writeFileAtomic(path, new Uint8Array([0x7b, 0x7d]));
    assert.equal(await readFile(path, 'utf8'), '{}');
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    assert.deepEqual(await readdir(dir), ['a.json']);
  });

  test('honours an explicit mode', async () => {
    const path = join(dir, 'b');
    await writeFileAtomic(path, 'x', 0o644);
    assert.equal((await stat(path)).mode & 0o777, 0o644);
  });

  test('a failed rename cleans up its temp file', async () => {
    // Renaming a file over a non-empty directory fails.
    const target = join(dir, 'target');
    await mkdir(join(target, 'child'), { recursive: true });
    await assert.rejects(writeFileAtomic(target, 'new'));
    const names = await readdir(dir);
    assert.deepEqual(names, ['target']);
    assert.ok(!names.some((n) => n.includes(TEMP_MARKER)));
  });

  test('readJsonFile: null when missing, throws on garbage', async () => {
    assert.equal(await readJsonFile(join(dir, 'missing.json')), null);
    await writeFile(join(dir, 'bad.json'), '{');
    await assert.rejects(readJsonFile(join(dir, 'bad.json')), SyntaxError);
    await writeFile(join(dir, 'ok.json'), '[1]');
    assert.deepEqual(await readJsonFile(join(dir, 'ok.json')), [1]);
  });

  test('removeFile ignores files that are already gone', async () => {
    await removeFile(join(dir, 'nothing'));
    await writeFile(join(dir, 'x'), '');
    await removeFile(join(dir, 'x'));
    assert.deepEqual(await readdir(dir), []);
  });
});
