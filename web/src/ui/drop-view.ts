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
  setBusy,
  toast,
} from './components.ts';
import { h, uid } from './dom.ts';
import { isAbort, messageFor } from './errors.ts';
import { fileListView } from './file-list.ts';
import { strings } from './i18n/index.ts';
import { watchIdle } from './idle.ts';
import type { NewPicture } from './new-picture.ts';
import { type Saver, saveBlob } from './saver.ts';
import { type UploadArea, uploadArea } from './upload-area.ts';

export { IDLE_LOCK_MS } from './idle.ts';

export const REFRESH_MS = 20_000;

/** `idle`: nobody used the page for IDLE_LOCK_MS. `user`: Lock, or leaving the page. */
export type LockReason = 'user' | 'idle';

export interface DropViewOptions {
  readonly session: DropSession;
  readonly config: PublicConfig;
  readonly saver: Saver;
  readonly onLock: (reason: LockReason) => void;
  /** The drop picture this drop was just made with ("Picture" on the unlock view). */
  readonly picture?: NewPicture;
  /**
   * Cover mode (M13): "New drop picture", shown while the upload key is valid, makes a drop
   * picture, saves it and opens its drop in place of this one.
   */
  readonly onNewPicture?: () => Promise<void>;
  /**
   * Whether files are moving (uploads or downloads, paused ones too): called as the view opens,
   * then whenever that may have changed, until the view is destroyed (M19: the tab's icon).
   */
  readonly onTransfers?: (busy: boolean) => void;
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
    onBusyChange: () => transfersChanged(),
  });

  const timer = setInterval(() => {
    if (document.visibilityState === 'visible') void refresh();
  }, REFRESH_MS);
  // A phone freezes a page in the background: back in view, it locks before anything else runs.
  const onVisible = (): void => {
    if (document.visibilityState !== 'visible') return;
    if (idleWatch.idle()) lockNow('idle');
    else if (Date.now() - lastRefresh >= REFRESH_MS) void refresh();
  };
  document.addEventListener('visibilitychange', onVisible);

  // ── Uploads ──
  const newPicture = options.onNewPicture
    ? button(strings.newDropPicture, { variant: 'outline', attrs: { hidden: '' } })
    : undefined;
  const uploads: UploadArea | undefined = config.uploadsEnabled
    ? uploadArea({
        session,
        config,
        onUploaded: () => void refresh(),
        onBusyChange: () => transfersChanged(),
        ...(newPicture && {
          onKeyState: (valid: boolean) => {
            newPicture.hidden = !valid;
          },
        }),
      })
    : undefined;
  const uploadSection = uploads
    ? uploads.el
    : h(
        'section',
        { 'data-section': 'uploads-closed' },
        alert(strings.uploadsClosedTitle, strings.uploadsClosedBody, 'warning'),
      );

  const busy = (): boolean => files.busy || uploads?.busy === true;
  // The transfers destroy() cancels end during it (uploads) or after it (downloads): by then the
  // view has nothing more to say, or it would put a dot back on a locked drop's tab.
  const transfersChanged = (): void => {
    if (!controller.signal.aborted) options.onTransfers?.(busy());
  };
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
  // IDLE_LOCK_MS, hidden or not; uploads and downloads in progress (paused ones too) count as use.
  const idleWatch = watchIdle({ busy, onIdle: () => lockNow('idle') });

  const destroy = (): void => {
    controller.abort();
    clearInterval(timer);
    idleWatch.stop();
    document.removeEventListener('visibilitychange', onVisible);
    window.removeEventListener('beforeunload', guard);
    window.removeEventListener('online', onOnline);
    window.removeEventListener('pagehide', onPageHide);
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
  /** Leaving with transfers running cancels them: asked first. */
  const mayLeave = async (): Promise<boolean> =>
    !busy() ||
    confirmDialog({
      title: strings.lockTitle,
      body: strings.lockBusy,
      confirm: strings.lockConfirm,
      destructive: true,
    });
  const lock = button([icons.lock(), strings.lock], {
    variant: 'outline',
    onClick: async () => {
      if (await mayLeave()) lockNow('user');
    },
  });

  // ── New drop picture (cover mode) ──
  let making = false;
  newPicture?.addEventListener('click', async () => {
    if (making || !options.onNewPicture || !(await mayLeave())) return;
    making = true;
    setBusy(newPicture, true, strings.opening);
    // On success the new drop's view replaces this one, which is destroyed.
    options.onNewPicture().then(
      () => undefined,
      (err: unknown) => {
        if (controller.signal.aborted) return;
        making = false;
        setBusy(newPicture, false);
        toast(messageFor(err), 'error');
      },
    );
  });

  showUsage();
  transfersChanged();
  const el = h(
    'div',
    { class: 'stack-lg', 'data-view': 'drop' },
    h(
      'section',
      {
        class: newPicture ? 'card drop-header has-actions' : 'card drop-header',
        'aria-labelledby': 'drop-title',
      },
      h('div', {}, h('h2', { class: 'card-title', id: 'drop-title' }, strings.dropTitle), usage),
      newPicture ? h('div', { class: 'header-actions' }, newPicture, lock) : lock,
    ),
    options.picture ? pictureNote(options.picture) : null,
    files.el,
    uploadSection,
  );

  return { el, destroy };
}
