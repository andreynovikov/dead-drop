/**
 * Entry point: loads the public config, checks that WebCrypto is there, then shows the unlock
 * view; opening a drop swaps in the drop view, and "Lock" swaps back.
 */
import type { PublicConfig } from '../../../shared/contract.ts';
import { ApiClient } from '../core/api.ts';
import type { DropSession } from '../core/session.ts';
import { APP_ROOT, appUrl } from './base.ts';
import { alert, button, spinner, toast } from './components.ts';
import { h, setChildren } from './dom.ts';
import { type DropView, dropView, IDLE_LOCK_MS } from './drop-view.ts';
import { applyLocale, strings } from './i18n/index.ts';
import { Saver } from './saver.ts';
import { StreamDownloads } from './stream-download.ts';
import { type NewPicture, unlockView } from './unlock-view.ts';

function header(): HTMLElement {
  return h(
    'header',
    { class: 'header' },
    h('img', { src: appUrl('favicon.svg'), alt: '' }),
    h(
      'div',
      {},
      h('h1', { class: 'title' }, strings.appName),
      h('p', { class: 'muted' }, strings.tagline),
    ),
  );
}

/** Runs `show` once the page is visible: a toast that comes and goes in a hidden tab is never seen. */
function whenVisible(show: () => void): void {
  if (document.visibilityState === 'visible') {
    show();
    return;
  }
  const onVisible = (): void => {
    if (document.visibilityState !== 'visible') return;
    document.removeEventListener('visibilitychange', onVisible);
    show();
  };
  document.addEventListener('visibilitychange', onVisible);
}

function start(root: HTMLElement): void {
  const view = h('div', { class: 'view' });
  root.replaceChildren(header(), view);
  const api = new ApiClient({ baseUrl: APP_ROOT });
  let current: DropView | undefined;
  let saver: Saver | undefined;
  // Registered early, so the download worker is active by the time a download starts.
  const streaming = StreamDownloads.setup();
  const setMode = (mode: string): void => {
    root.dataset.download = mode; // 'stream' or 'blob', for tests and support
  };

  const ready = (): void => {
    root.dataset.ready = 'true';
  };

  const showUnlock = (config: PublicConfig): void => {
    current?.destroy();
    current = undefined;
    setChildren(
      view,
      unlockView({ api, config, onOpen: (s, picture) => showDrop(config, s, picture) }),
    );
  };

  const showDrop = (config: PublicConfig, session: DropSession, picture?: NewPicture): void => {
    saver ??= new Saver(streaming, config.limits.blobFallbackWarnBytes, setMode);
    current = dropView({
      session,
      config,
      saver,
      ...(picture && { picture }),
      onLock: (reason) => {
        showUnlock(config);
        if (reason === 'idle') whenVisible(() => toast(strings.lockedIdle(IDLE_LOCK_MS / 60_000)));
        else toast(strings.locked);
      },
    });
    setChildren(view, current.el);
  };

  if (!window.isSecureContext || !globalThis.crypto?.subtle) {
    setChildren(view, alert(strings.noCryptoTitle, strings.noCryptoBody, 'error'));
    ready();
    return;
  }

  const load = (): void => {
    setChildren(view, h('p', { class: 'muted loading' }, spinner(), strings.loading));
    api.config().then(
      (config) => {
        showUnlock(config);
        ready();
      },
      () => {
        const retry = button(strings.retry, { variant: 'outline', onClick: load });
        setChildren(
          view,
          h(
            'div',
            { class: 'stack' },
            alert(strings.configFailedTitle, strings.configFailedBody, 'error'),
            retry,
          ),
        );
        ready();
      },
    );
  };
  load();
}

applyLocale(document.documentElement);
const root = document.getElementById('app');
if (root) start(root);
