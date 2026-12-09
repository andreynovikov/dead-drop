import assert from 'node:assert/strict';
import { mkdir, mkdtemp, open, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';
import {
  type PositionalWriter,
  readJsonFile,
  removeFile,
  TEMP_MARKER,
  writeFileAtomic,
  writeFully,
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

  /** A file of `size` bytes whose writes take at most `most` bytes each, and a log of them. */
  function shortWriter(size: number, most: number) {
    const file = new Uint8Array(size);
    const calls: [offset: number, length: number, position: number][] = [];
    const writer: PositionalWriter = {
      write: async (buffer, offset, length, position) => {
        if (calls.length === 1000) throw new Error('still writing after 1000 writes');
        calls.push([offset, length, position]);
        const taken = Math.min(length, most);
        file.set(buffer.subarray(offset, offset + taken), position);
        return { bytesWritten: taken };
      },
    };
    return { file, calls, writer };
  }

  test('writeFully goes on after a short write until every byte is written (review L17)', async () => {
    const bytes = Uint8Array.from({ length: 10 }, (_, i) => i + 1);
    const { file, calls, writer } = shortWriter(20, 4);
    await writeFully(writer, bytes, 5);
    assert.deepEqual([...file], [0, 0, 0, 0, 0, ...bytes, 0, 0, 0, 0, 0]);
    assert.deepEqual(calls, [
      [0, 10, 5],
      [4, 6, 9],
      [8, 2, 13],
    ]);

    const whole = shortWriter(10, 100);
    await writeFully(whole.writer, bytes, 0);
    assert.equal(whole.calls.length, 1);
    await writeFully(whole.writer, new Uint8Array(0), 3);
    assert.equal(whole.calls.length, 1, 'nothing to write, no write');
  });

  test('writeFully fails with EIO on a write that makes no progress, instead of spinning', async () => {
    const { writer } = shortWriter(10, 0);
    await assert.rejects(writeFully(writer, new Uint8Array(3), 0), { code: 'EIO' });
  });

  test('writeFully writes through a real FileHandle at its position', async () => {
    const path = join(dir, 'part');
    await writeFile(path, new Uint8Array(8));
    const handle = await open(path, 'r+');
    try {
      await writeFully(handle, Uint8Array.from([7, 8, 9]), 4);
    } finally {
      await handle.close();
    }
    assert.deepEqual([...(await readFile(path))], [0, 0, 0, 0, 7, 8, 9, 0]);
  });
});
