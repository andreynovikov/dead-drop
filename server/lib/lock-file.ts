import { open, readFile, rm, stat } from 'node:fs/promises';

/** Another process holds the lock. */
export class LockedError extends Error {
  override readonly name = 'LockedError';
}

/** A lock without a readable PID is a crash mid-acquire only once it's this old. */
const EMPTY_LOCK_GRACE_MS = 10_000;

/**
 * Runs `fn` while holding an exclusive lock file containing our PID. Locks of dead processes are
 * taken over, so a crash never needs manual cleanup. Single-host only (like the rest of the app).
 */
export async function withLockFile<T>(path: string, fn: () => Promise<T>): Promise<T> {
  await acquire(path);
  try {
    return await fn();
  } finally {
    await rm(path, { force: true });
  }
}

async function acquire(path: string): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const handle = await open(path, 'wx', 0o600);
      try {
        await handle.writeFile(`${process.pid}\n`);
      } finally {
        await handle.close();
      }
      return;
    } catch (err) {
      if (!(err instanceof Error && 'code' in err && err.code === 'EEXIST')) throw err;
    }
    if (await isHeld(path)) throw new LockedError(`${path} is held by another running process`);
    await rm(path, { force: true });
  }
  throw new LockedError(`could not acquire ${path}`);
}

async function isHeld(path: string): Promise<boolean> {
  let text: string;
  let age: number;
  try {
    [text, age] = await Promise.all([
      readFile(path, 'utf8'),
      stat(path).then((s) => Date.now() - s.mtimeMs),
    ]);
  } catch {
    return false; // released meanwhile
  }
  const pid = Number(text.trim());
  if (!Number.isSafeInteger(pid) || pid <= 0) return age < EMPTY_LOCK_GRACE_MS;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: the process exists but belongs to someone else.
    return err instanceof Error && 'code' in err && err.code === 'EPERM';
  }
}
