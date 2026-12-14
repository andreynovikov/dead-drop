/**
 * The open drop (decision 17): its file list and the upload area in one view. The list refreshes
 * every 20 s while the page is visible, after each upload and on demand. "Lock" drops the session
 * and its derived keys and returns to the unlock view, as do leaving the page for the
 * back/forward cache and 15 minutes without use.
 */
import type { PublicConfig } from '../../../shared/contract.ts';
import type { DropSession } from '../core/session.ts';
import {
  alert,
  button,
  clearToasts,
  closeDialogs,
  confirmDialog,
  icons,
  toast,
} from './components.ts';
import { h, uid } from './dom.ts';
import { isAbort } from './errors.ts';
import { fileListView } from './file-list.ts';
import { strings } from './i18n/index.ts';
import { type Saver, saveBlob } from './saver.ts';
import type { NewPicture } from './unlock-view.ts';
import { type UploadArea, uploadArea } from './upload-area.ts';

export const REFRESH_MS = 20_000;
/** A drop nobody has used for this long locks by itself; a transfer in progress counts as use. */
export const IDLE_LOCK_MS = 15 * 60_000;
/** How often the idle clock is checked, so a device waking from sleep locks within seconds. */
const IDLE_CHECK_MS = 5_000;
/** What counts as use of the page. */
const ACTIVITY = ['pointerdown', 'pointermove', 'keydown', 'wheel', 'dragover'] as const;

/** `idle`: nobody used the page for IDLE_LOCK_MS. `user`: Lock, or leaving the page. */
export type LockReason = 'user' | 'idle';

export interface DropViewOptions {
  readonly session: DropSession;
  readonly config: PublicConfig;
  readonly saver: Saver;
  readonly onLock: (reason: LockReason) => void;
  /** The drop picture this drop was just made with ("Picture" on the unlock view). */
  readonly picture?: NewPicture;
}

export interface DropView {
  readonly el: HTMLElement;
  /** Stops timers, uploads and downloads, removes page-wide listeners, dialogs and toasts. */
  destroy(): void;
}

/**
 * What a new drop picture needs to keep working, and its code, as a fallback: shown until dismissed
 * or the drop locks (M12). "Save again" in case the browser didn't save it.
 */
function pictureNote(picture: NewPicture): HTMLElement {
  const titleId = uid('picture-title');
  const codeId = uid('picture-code');
  const copy = button(icons.copy(), {
    variant: 'ghost',
    size: 'icon',
    attrs: { 'aria-label': strings.copyPassword, title: strings.copyPassword },
    onClick: () => {
      navigator.clipboard.writeText(picture.code).then(
        () => toast(strings.copied, 'success'),
        () => toast(strings.copyFailed, 'error'),
      );
    },
  });
  const dismiss = button(icons.x(), {
    variant: 'ghost',
    size: 'icon',
    attrs: { 'aria-label': strings.dismiss, title: strings.dismiss },
  });
  const el = h(
    'section',
    { class: 'card stack picture-note', 'aria-labelledby': titleId, 'data-section': 'picture' },
    h(
      'div',
      { class: 'card-header' },
      h('h2', { class: 'card-title', id: titleId }, strings.pictureSavedTitle),
      dismiss,
    ),
    h('p', {}, strings.pictureSavedAs(picture.name)),
    h('p', { class: 'muted' }, strings.pictureIsSecret),
    h(
      'div',
      { class: 'field' },
      h('p', { class: 'label', id: codeId }, strings.pictureCode),
      h(
        'div',
        { class: 'picture-code-row' },
        h('code', { class: 'picture-code', dir: 'ltr', 'aria-labelledby': codeId }, picture.code),
        copy,
      ),
    ),
    button([icons.download(), strings.saveAgain], {
      variant: 'outline',
      size: 'sm',
      onClick: () => saveBlob(picture.blob, picture.name),
    }),
  );
  dismiss.addEventListener('click', () => el.remove());
  return el;
}

export function dropView(options: DropViewOptions): DropView {
  const { session, config } = options;
  const controller = new AbortController();

  const usage = h('p', { class: 'muted', 'data-usage': '' });
  // The files the list shows: a claimed burn file still counts on the server until it is purged,
  // but nobody can download it any more.
  const showUsage = (): void => {
    const files = session.files.filter((f) => !f.claimed);
    usage.textContent = strings.dropUsage(
      files.length,
      files.reduce((sum, f) => sum + f.size, 0),
      config.limits.maxDropFiles,
    );
  };

  // ── Refreshing ──
  let refreshing: Promise<void> | undefined;
  let again = false;
  let lastRefresh = Date.now();

  const refresh = (): Promise<void> => {
    if (refreshing) {
      again = true; // something changed while a refresh was in flight: run once more after it
      return refreshing;
    }
    refreshing = (async () => {
      do {
        again = false;
        try {
          await session.refresh(controller.signal);
          lastRefresh = Date.now();
          files.setStatus('');
          files.update();
          showUsage();
        } catch (err) {
          if (controller.signal.aborted || isAbort(err)) return;
          files.setStatus(strings.refreshFailed);
        }
      } while (again && !controller.signal.aborted);
    })().finally(() => {
      refreshing = undefined;
    });
    return refreshing;
  };

  const files = fileListView({
    session,
    openSink: options.saver.openSink,
    canDelete: config.uploadsEnabled,
    currentKey: () => uploads?.key ?? '',
    onRefresh: () => void refresh(),
    onChange: () => void refresh(),
  });

  const timer = setInterval(() => {
    if (document.visibilityState === 'visible') void refresh();
  }, REFRESH_MS);
  // A phone freezes a page in the background: back in view, it locks before anything else runs.
  const onVisible = (): void => {
    if (document.visibilityState !== 'visible') return;
    if (idle()) lockNow('idle');
    else if (Date.now() - lastRefresh >= REFRESH_MS) void refresh();
  };
  document.addEventListener('visibilitychange', onVisible);

  // ── Uploads ──
  const uploads: UploadArea | undefined = config.uploadsEnabled
    ? uploadArea({ session, config, onUploaded: () => void refresh() })
    : undefined;
  const uploadSection = uploads
    ? uploads.el
    : h(
        'section',
        { 'data-section': 'uploads-closed' },
        alert(strings.uploadsClosedTitle, strings.uploadsClosedBody, 'warning'),
      );

  const busy = (): boolean => files.busy || uploads?.busy === true;
  const guard = (event: BeforeUnloadEvent): void => {
    if (!busy()) return;
    event.preventDefault();
    event.returnValue = strings.leaveWarning; // older browsers need it set; none show the text
  };
  window.addEventListener('beforeunload', guard);
  // An upload that stopped keeps its reservation until the server hears so: releases that didn't
  // get through go again once the browser is back online, and when the page goes away.
  const onOnline = (): void => void session.retryReleases();
  // A page the browser keeps in its back/forward cache comes back whole on Back, keys and names
  // included, for whoever uses the device next. So such a page locks on its way out (review L8).
  const onPageHide = (event: PageTransitionEvent): void => {
    session.releaseOnExit();
    if (event.persisted) lockNow('user');
  };
  window.addEventListener('online', onOnline);
  window.addEventListener('pagehide', onPageHide);

  // ── Idle lock ──
  // A drop left open on a shared device locks by itself once nobody has used the page for
  // IDLE_LOCK_MS, hidden or not; uploads and downloads in progress (paused ones too) count as use
  // (review L8). Timers stand still while a device sleeps and run late after it wakes, so the
  // first input past the limit locks the drop instead of reaching it.
  let lastUsed = Date.now();
  const idle = (): boolean => {
    if (busy()) lastUsed = Date.now();
    return Date.now() - lastUsed >= IDLE_LOCK_MS;
  };
  const idleTimer = setInterval(() => {
    if (idle()) lockNow('idle');
  }, IDLE_CHECK_MS);
  const onActivity = (event: Event): void => {
    if (!idle()) {
      lastUsed = Date.now();
      return;
    }
    // A browser picks an event's path before it dispatches it, so without this the drop's own
    // handlers would still get the event, its keys focused on an element that has left the page.
    event.stopImmediatePropagation();
    lockNow('idle');
  };
  for (const type of ACTIVITY) window.addEventListener(type, onActivity, true);

  const destroy = (): void => {
    controller.abort();
    clearInterval(timer);
    clearInterval(idleTimer);
    document.removeEventListener('visibilitychange', onVisible);
    window.removeEventListener('beforeunload', guard);
    window.removeEventListener('online', onOnline);
    window.removeEventListener('pagehide', onPageHide);
    for (const type of ACTIVITY) window.removeEventListener(type, onActivity, true);
    uploads?.destroy();
    files.destroy();
    // A confirmation still open (Delete names its file) or a toast would outlive the view.
    closeDialogs();
    clearToasts();
  };
  const lockNow = (reason: LockReason): void => {
    destroy();
    options.onLock(reason);
  };

  // ── Lock ──
  const lock = button([icons.lock(), strings.lock], {
    variant: 'outline',
    onClick: async () => {
      if (busy()) {
        const confirmed = await confirmDialog({
          title: strings.lockTitle,
          body: strings.lockBusy,
          confirm: strings.lockConfirm,
          destructive: true,
        });
        if (!confirmed) return;
      }
      lockNow('user');
    },
  });

  showUsage();
  const el = h(
    'div',
    { class: 'stack-lg', 'data-view': 'drop' },
    h(
      'section',
      { class: 'card drop-header', 'aria-labelledby': 'drop-title' },
      h('div', {}, h('h2', { class: 'card-title', id: 'drop-title' }, strings.dropTitle), usage),
      lock,
    ),
    options.picture ? pictureNote(options.picture) : null,
    files.el,
    uploadSection,
  );

  return { el, destroy };
}
