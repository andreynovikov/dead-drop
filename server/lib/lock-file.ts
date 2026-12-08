import { randomBytes } from 'node:crypto';
import { open, readFile, rename, rm, stat } from 'node:fs/promises';

/** Another process holds the lock. */
export class LockedError extends Error {
  override readonly name = 'LockedError';
}

/**
 * A lock younger than this is held whatever its PID says. A PID can't be checked across PID
 * namespaces (`docker run … keys` next to `docker exec … keys`), and keys commands hold the lock for
 * milliseconds, so this only delays taking over after a crash (review L5).
 */
export const FRESH_LOCK_MS = 10_000;
/** No command holds the lock this long: an older lock is stale even if its PID was reused. */
export const MAX_HOLD_MS = 10 * 60_000;

/**
 * Runs `fn` while holding an exclusive lock file containing our PID and a token of this hold. Locks
 * of dead processes are taken over, so a crash never needs manual cleanup. Single-host only (like
 * the rest of the app).
 */
export async function withLockFile<T>(path: string, fn: () => Promise<T>): Promise<T> {
  const content = `${process.pid} ${randomBytes(8).toString('hex')}\n`;
  await acquire(path, content);
  try {
    return await fn();
  } finally {
    // Only our own lock: one taken over meanwhile (we hung past MAX_HOLD_MS) belongs to another.
    if ((await readFile(path, 'utf8').catch(() => '')) === content) await rm(path, { force: true });
  }
}

async function acquire(path: string, content: string): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt++) {
    if (await create(path, content)) return;
    const state = await lockState(path);
    if (state === 'held') throw new LockedError(heldMessage(path));
    if (state === 'stale' && (await takeOver(path, content))) return;
    // Released (or taken over and released) meanwhile: try again.
  }
  throw new LockedError(`could not acquire ${path}`);
}

/**
 * Replaces a stale lock with ours. Removing it and then creating ours would race: two processes
 * could both judge it stale, and one's removal could delete the other's new lock. So takeovers
 * take a second lock first, check again under it, and rename ours over the stale one: the lock
 * path is never empty, so a plain `create` can't win meanwhile either. Returns false if the lock
 * was released meanwhile. Exported for tests.
 */
export async function takeOver(path: string, content: string): Promise<boolean> {
  const guard = `${path}.takeover`;
  if (!(await create(guard, content))) {
    // A takeover in progress holds the guard for milliseconds; one that crashed left it stale.
    if ((await lockState(guard)) === 'held') throw new LockedError(heldMessage(path));
    await rm(guard, { force: true });
    if (!(await create(guard, content))) throw new LockedError(heldMessage(path));
  }
  try {
    const state = await lockState(path);
    if (state === 'held') throw new LockedError(heldMessage(path));
    if (state === 'missing') return false;
    const temp = `${path}.${randomBytes(6).toString('hex')}`;
    if (!(await create(temp, content))) throw new LockedError(`could not acquire ${path}`);
    try {
      await rename(temp, path);
    } catch (err) {
      await rm(temp, { force: true });
      throw err;
    }
    return true;
  } finally {
    await rm(guard, { force: true });
  }
}

/** Creates `path` with `content` unless it exists. */
async function create(path: string, content: string): Promise<boolean> {
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(path, 'wx', 0o600);
  } catch (err) {
    if (err instanceof Error && 'code' in err && err.code === 'EEXIST') return false;
    throw err;
  }
  try {
    await handle.writeFile(content);
  } finally {
    await handle.close();
  }
  return true;
}

async function lockState(path: string): Promise<'held' | 'stale' | 'missing'> {
  let text: string;
  let age: number;
  try {
    [text, age] = await Promise.all([
      readFile(path, 'utf8'),
      stat(path).then((s) => Date.now() - s.mtimeMs),
    ]);
  } catch {
    return 'missing'; // released meanwhile
  }
  if (age < FRESH_LOCK_MS) return 'held';
  if (age >= MAX_HOLD_MS) return 'stale';
  const pid = Number(text.trim().split(/\s+/)[0]);
  if (!Number.isSafeInteger(pid) || pid <= 0) return 'stale'; // a crash mid-create, long ago
  try {
    process.kill(pid, 0);
    return 'held';
  } catch (err) {
    // EPERM: the process exists but belongs to someone else.
    return err instanceof Error && 'code' in err && err.code === 'EPERM' ? 'held' : 'stale';
  }
}

function heldMessage(path: string): string {
  return (
    `${path} is held by another process. If none is running (a crash), it is taken over ` +
    `once ${FRESH_LOCK_MS / 1000} s old`
  );
}
