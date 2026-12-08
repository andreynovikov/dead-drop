/**
 * Keeps the screen on while transfers run (review H1): a phone that dims and locks suspends the
 * page, and the transfer with it. Uploads and downloads share one lock, counted. Browsers release
 * it whenever the page is hidden, so it is taken again when the page comes back into view. Where
 * there is no Wake Lock API, or the browser refuses (battery saver), transfers run without it.
 */
let holders = 0;
let sentinel: WakeLockSentinel | undefined;
let requesting = false;

async function acquire(): Promise<void> {
  if (holders === 0 || sentinel || requesting) return;
  if (!('wakeLock' in navigator) || document.visibilityState !== 'visible') return;
  requesting = true;
  try {
    const lock = await navigator.wakeLock.request('screen');
    if (holders === 0) {
      void lock.release().catch(() => undefined);
      return;
    }
    sentinel = lock;
    lock.addEventListener('release', () => {
      if (sentinel === lock) sentinel = undefined;
    });
  } catch {
    // Refused (no permission, battery saver, page hidden meanwhile): carry on without it.
  } finally {
    requesting = false;
  }
}

document.addEventListener('visibilitychange', () => void acquire());

/** Holds the screen on until the returned function is called (once; later calls do nothing). */
export function holdWakeLock(): () => void {
  holders++;
  void acquire();
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    holders--;
    if (holders === 0 && sentinel) {
      const lock = sentinel;
      sentinel = undefined;
      void lock.release().catch(() => undefined);
    }
  };
}
