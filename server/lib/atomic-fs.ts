import { randomBytes } from 'node:crypto';
import { open, readFile, rename, rm } from 'node:fs/promises';
import { dirname } from 'node:path';

/** Suffix of in-flight temp files; anything carrying it is garbage after a crash. */
export const TEMP_MARKER = '.tmp-';

/**
 * Crash-safe write: temp file in the same directory → fsync → rename → fsync directory.
 * Readers see either the old or the new content, never a torn file.
 */
export async function writeFileAtomic(
  path: string,
  data: string | Uint8Array,
  mode = 0o600,
  /** Hands the file to this user and group before it takes the place of the old one (root only). */
  owner?: { readonly uid: number; readonly gid: number },
): Promise<void> {
  const temp = `${path}${TEMP_MARKER}${randomBytes(6).toString('hex')}`;
  const handle = await open(temp, 'wx', mode);
  try {
    await handle.writeFile(data);
    if (owner) await handle.chown(owner.uid, owner.gid);
    await handle.sync();
  } catch (err) {
    await handle.close();
    await rm(temp, { force: true });
    throw err;
  }
  await handle.close();
  try {
    await rename(temp, path);
  } catch (err) {
    await rm(temp, { force: true });
    throw err;
  }
  await fsyncDir(dirname(path));
}

export async function fsyncDir(dir: string): Promise<void> {
  const handle = await open(dir, 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** Parsed JSON, or null if the file doesn't exist. Throws on unreadable or invalid JSON. */
export async function readJsonFile(path: string): Promise<unknown> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (err) {
    if (isNotFound(err)) return null;
    throw err;
  }
  return JSON.parse(text);
}

export function isNotFound(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'code' in err && err.code === 'ENOENT';
}

/** rm that ignores files which are already gone. */
export async function removeFile(path: string): Promise<void> {
  await rm(path, { force: true });
}

/** A file open for positional writes, as `FileHandle` is. */
export interface PositionalWriter {
  write(
    buffer: Uint8Array,
    offset: number,
    length: number,
    position: number,
  ): Promise<{ readonly bytesWritten: number }>;
}

/**
 * Writes all of `bytes` at `position`. One write may write less than asked (close to ENOSPC, for one)
 * and say so only in `bytesWritten`; the rest would be left a hole of zeros (review L17).
 */
export async function writeFully(
  handle: PositionalWriter,
  bytes: Uint8Array,
  position: number,
): Promise<void> {
  let written = 0;
  while (written < bytes.length) {
    const left = bytes.length - written;
    const { bytesWritten } = await handle.write(bytes, written, left, position + written);
    if (!(bytesWritten > 0)) {
      throw Object.assign(new Error('a write made no progress'), { code: 'EIO' });
    }
    written += bytesWritten;
  }
}
