/**
 * Cover mode's sender view (M13): what a key picture opens. "New drop picture" makes a drop
 * picture, saves it and opens its drop, with the key in the upload area; "Use a drop picture" opens
 * the drop of one made before. The key is held in memory only (settings.ts), and Lock, the idle
 * lock or leaving the page returns to the cover.
 */
import type { KeyCheckResponse } from '../../../shared/contract.ts';
import type { CanonicalPassword } from '../core/password.ts';
import { button, icons, setBusy } from './components.ts';
import { h } from './dom.ts';
import { messageFor } from './errors.ts';
import { strings } from './i18n/index.ts';
import { watchIdle } from './idle.ts';
import {
  acceptDroppedFile,
  pictureFileInput,
  pictureFileProblem,
  readPictureFile,
} from './picture-input.ts';

export interface SenderViewOptions {
  /** The key check that let the browser in. */
  readonly check: KeyCheckResponse;
  /** Makes a drop picture, saves it and opens its drop (the view is replaced). */
  readonly newPicture: () => Promise<void>;
  /** Opens the drop of a picture's code (the view is replaced). */
  readonly open: (password: CanonicalPassword) => Promise<void>;
  readonly onLock: () => void;
}

export interface SenderView {
  readonly el: HTMLElement;
  destroy(): void;
}

export function senderView(options: SenderViewOptions): SenderView {
  const { check } = options;
  const make = button(strings.newDropPicture);
  // A picture dragged over the view lights this button up (styles.css), as it does the other
  // picture fields.
  const use = button([icons.image(), strings.useDropPicture], {
    variant: 'outline',
    attrs: { 'data-drop-target': '' },
  });
  const failure = h('p', { class: 'form-error', role: 'alert' });
  const room =
    check.remainingLiveFiles < 1
      ? strings.errors.QUOTA_KEY_LIVE
      : strings.keyOk(Math.min(check.remainingDailyBytes, check.remainingLiveBytes));

  let opening = false;
  const run = (target: HTMLButtonElement, task: () => Promise<void>): void => {
    if (opening) return;
    opening = true;
    failure.textContent = '';
    setBusy(target, true, strings.opening);
    make.disabled = true;
    use.disabled = true;
    // On success the drop's view replaces this one.
    task().catch((err: unknown) => {
      opening = false;
      setBusy(target, false);
      make.disabled = false;
      use.disabled = false;
      failure.textContent = messageFor(err);
    });
  };

  const usePictureFile = (file: File): void => {
    if (opening) return;
    failure.textContent = '';
    readPictureFile(file).then(
      (result) => {
        const problem = pictureFileProblem(result);
        if (problem !== null) failure.textContent = problem;
        else if (result.kind === 'key') failure.textContent = strings.pictureIsKey;
        else if (result.kind !== 'drop') failure.textContent = strings.pictureNoDrop;
        else run(use, () => options.open(result.password));
      },
      () => {
        failure.textContent = strings.pictureUnreadable;
      },
    );
  };
  const picker = pictureFileInput(usePictureFile);

  make.addEventListener('click', () => run(make, options.newPicture));
  use.addEventListener('click', () => picker.click());

  const idleWatch = watchIdle({ busy: () => opening, onIdle: () => leave() });
  // A page the browser keeps for Back would come back with the key in it (review L8).
  const onPageHide = (event: PageTransitionEvent): void => {
    if (event.persisted) leave();
  };
  window.addEventListener('pagehide', onPageHide);
  const destroy = (): void => {
    idleWatch.stop();
    window.removeEventListener('pagehide', onPageHide);
  };
  const leave = (): void => {
    destroy();
    options.onLock();
  };

  const lock = button([icons.lock(), strings.lock], { variant: 'outline', onClick: leave });
  const el = h(
    'section',
    { class: 'card stack', 'aria-labelledby': 'sender-title', 'data-view': 'sender' },
    h(
      'div',
      { class: 'drop-header' },
      h(
        'div',
        {},
        h('h2', { class: 'card-title', id: 'sender-title' }, strings.senderTitle),
        h('p', { class: 'muted', 'data-key-room': '' }, room),
      ),
      lock,
    ),
    h('p', {}, strings.senderIntro),
    h('div', { class: 'actions' }, make, use),
    failure,
    h('p', { class: 'muted' }, strings.senderMiss),
    picker,
  );
  acceptDroppedFile(el, usePictureFile);
  return { el, destroy };
}
