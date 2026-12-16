/**
 * Entry point: loads the public config, checks that WebCrypto is there, then shows the unlock
 * view; opening a drop swaps in the drop view, and "Lock" swaps back.
 *
 * In cover mode (M13) the page at the root is the cover's, which has no `#app`: it loads this
 * module once a picture of ours has let the browser in, and calls `startCovered`.
 */
import { COVER_API, COVER_APP_STYLES, type PublicConfig } from '../../../shared/contract.ts';
import { ApiClient } from '../core/api.ts';
import { type CanonicalPassword, generateCode } from '../core/password.ts';
import { DropSession } from '../core/session.ts';
import type { StartCovered } from '../cover/start.ts';
import { APP_ROOT, appUrl } from './base.ts';
import { alert, button, spinner, toast } from './components.ts';
import { h, setChildren } from './dom.ts';
import { type DropView, dropView, IDLE_LOCK_MS } from './drop-view.ts';
import { tabIcon } from './favicon.ts';
import { applyLocale, strings } from './i18n/index.ts';
import { drawDropPicture, type NewPicture } from './new-picture.ts';
import { operatorFooter } from './operator.ts';
import { Saver, saveBlob } from './saver.ts';
import { senderView } from './sender-view.ts';
import { rememberNothing, saveUploadKey } from './settings.ts';
import { StreamDownloads } from './stream-download.ts';
import { unlockView } from './unlock-view.ts';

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
  // The tab's icon follows the drop's state (M19). Cover mode, below, leaves its icon alone.
  const showTab = tabIcon(document.querySelector<HTMLLinkElement>('link[rel="icon"]'));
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
    showTab('closed');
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
      onTransfers: (busy) => showTab(busy ? 'transfer' : 'open'),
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
        // Under both views, so it stays as the page moves between them.
        const footer = operatorFooter(config.operator);
        if (footer) root.append(footer);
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

/** Loads a stylesheet and resolves once it applies. */
function loadStylesheet(href: string): Promise<HTMLLinkElement> {
  return new Promise((resolve, reject) => {
    const link = h('link', { rel: 'stylesheet', href });
    link.addEventListener('load', () => resolve(link), { once: true });
    link.addEventListener(
      'error',
      () => {
        link.remove();
        reject(new Error('stylesheet failed to load'));
      },
      { once: true },
    );
    document.head.append(link);
  });
}

/** Resolves `promise`, or gives up waiting after `ms`. */
function within(promise: Promise<unknown>, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    void promise.then(
      () => {
        clearTimeout(timer);
        resolve();
      },
      () => {
        clearTimeout(timer);
        resolve();
      },
    );
  });
}

/**
 * Cover mode (M13): the app takes over the cover's page once a picture of ours has opened a drop
 * with files (its drop view) or checked a valid key (the sender view). No unlock view, no name or
 * logo, the cover's title kept, nothing remembered in the browser. Lock and the idle lock unregister
 * the download worker and load the cover again, which drops every key with the page.
 *
 * Everything that can fail runs before the page changes, so a failure leaves the cover as it was.
 */
export const startCovered: StartCovered = async (root, entry, options) => {
  const { config } = entry;
  const api = new ApiClient({ baseUrl: APP_ROOT, dialect: COVER_API });
  const opened =
    entry.kind === 'drop'
      ? await DropSession.fromOpened(api, entry.keys, entry.session, options.solvePow)
      : undefined;
  const stylesheet = await loadStylesheet(appUrl(COVER_APP_STYLES));

  rememberNothing();
  if (entry.kind === 'key') saveUploadKey(entry.key);
  const streaming = StreamDownloads.setup();
  const saver = new Saver(streaming, config.limits.blobFallbackWarnBytes, (mode) => {
    root.dataset.download = mode;
  });
  const view = h('div', { class: 'view' });
  let current: { destroy(): void } | undefined;
  let left = false;

  const leave = (): void => {
    if (left) return;
    left = true;
    current?.destroy();
    current = undefined;
    view.replaceChildren();
    const unregister = streaming.then(() => StreamDownloads.unregister());
    void within(unregister, 3000).then(() => location.replace(APP_ROOT));
  };

  const showDrop = (session: DropSession, picture?: NewPicture): void => {
    if (left) return;
    current?.destroy();
    const drop: DropView = dropView({
      session,
      config,
      saver,
      ...(picture && { picture }),
      onLock: leave,
      onNewPicture: () => newPicture(),
    });
    current = drop;
    setChildren(view, drop.el);
  };
  const open = async (password: CanonicalPassword, picture?: NewPicture): Promise<void> => {
    const session = await DropSession.open(api, config, password, { solvePow: options.solvePow });
    showDrop(session, picture);
  };
  const newPicture = async (): Promise<void> => {
    const picture = await drawDropPicture(generateCode());
    saveBlob(picture.blob, picture.name);
    await open(picture.code, picture);
  };

  for (const link of document.querySelectorAll('link[rel="stylesheet"]')) {
    if (link !== stylesheet) link.remove();
  }
  root.className = 'container';
  root.replaceChildren(view);
  if (opened) showDrop(opened);
  else if (entry.kind === 'key') {
    const sender = senderView({ check: entry.check, newPicture, open, onLock: leave });
    current = sender;
    setChildren(view, sender.el);
  }
  root.dataset.ready = 'true';
};

applyLocale(document.documentElement);
const root = document.getElementById('app');
if (root) start(root);
