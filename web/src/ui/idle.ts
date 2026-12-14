/**
 * The idle lock's clock (review L8): a view holding keys locks itself once nobody has used the page
 * for IDLE_LOCK_MS, hidden or not. Timers stand still while a device sleeps and run late after it
 * wakes, so the first input past the limit locks instead of reaching the page.
 */

/** A view nobody has used for this long locks by itself; a transfer in progress counts as use. */
export const IDLE_LOCK_MS = 15 * 60_000;
/** How often the idle clock is checked, so a device waking from sleep locks within seconds. */
const IDLE_CHECK_MS = 5_000;
/** What counts as use of the page. */
const ACTIVITY = ['pointerdown', 'pointermove', 'keydown', 'wheel', 'dragover'] as const;

export interface IdleWatch {
  /** Whether the limit has passed (work in progress resets the clock). */
  idle(): boolean;
  stop(): void;
}

/**
 * Calls `onIdle` once the page has gone unused for IDLE_LOCK_MS; `busy` work (uploads, downloads,
 * paused ones too) counts as use. The caller stops the watch, usually in `onIdle`.
 */
export function watchIdle(options: {
  readonly busy: () => boolean;
  readonly onIdle: () => void;
}): IdleWatch {
  let lastUsed = Date.now();
  const idle = (): boolean => {
    if (options.busy()) lastUsed = Date.now();
    return Date.now() - lastUsed >= IDLE_LOCK_MS;
  };
  const timer = setInterval(() => {
    if (idle()) options.onIdle();
  }, IDLE_CHECK_MS);
  const onActivity = (event: Event): void => {
    if (!idle()) {
      lastUsed = Date.now();
      return;
    }
    // A browser picks an event's path before it dispatches it, so without this the view's own
    // handlers would still get the event, its keys focused on an element that has left the page.
    event.stopImmediatePropagation();
    options.onIdle();
  };
  for (const type of ACTIVITY) window.addEventListener(type, onActivity, true);
  return {
    idle,
    stop() {
      clearInterval(timer);
      for (const type of ACTIVITY) window.removeEventListener(type, onActivity, true);
    },
  };
}
