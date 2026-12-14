/**
 * The upload area: upload key (remembered on this device, checked when it changes), expiry and
 * burn options for the next batch, a drop zone with a file picker, and a queue that uploads one
 * file at a time with per-file progress and cancel. An upload that loses the network pauses and
 * carries on where it stopped once the browser is back online, or on Retry (review H1). The key
 * field also takes a key picture (M12), chosen or dropped on it, as it takes a typed key.
 */
import type { PublicConfig } from '../../../shared/contract.ts';
import { ApiClientError } from '../core/api.ts';
import { displayName } from '../core/filename.ts';
import type { DropSession } from '../core/session.ts';
import { uploadFile } from '../core/upload.ts';
import { uploadKeyFormat } from '../core/upload-key.ts';
import { button, field, icons, progressBar, showFileName, toast } from './components.ts';
import { h, uid } from './dom.ts';
import { codeOf, keyFormatProblem, messageFor } from './errors.ts';
import { strings } from './i18n/index.ts';
import {
  acceptDroppedFile,
  pictureFileInput,
  pictureFileProblem,
  readPictureFile,
} from './picture-input.ts';
import { forgetUploadKey, loadUploadKey, saveUploadKey } from './settings.ts';
import { holdWakeLock } from './wake-lock.ts';

/** How often a paused upload tries again while the browser believes it is online. */
const PAUSED_CHECK_MS = 30_000;

/** Failures that are about the key rather than the file: shown on the key field too. */
const KEY_ERRORS: ReadonlySet<string> = new Set([
  'KEY_REQUIRED',
  'KEY_INVALID',
  'KEY_EXPIRED',
  'UPLOADS_DISABLED',
]);

type ItemState = 'queued' | 'running' | 'paused' | 'done' | 'failed' | 'cancelled';

interface QueueItem {
  readonly file: File;
  readonly key: string;
  readonly ttlSeconds: number;
  readonly burn: boolean;
  readonly controller: AbortController;
  readonly el: HTMLElement;
  readonly status: HTMLElement;
  readonly progress: HTMLProgressElement;
  readonly cancel: HTMLButtonElement;
  readonly retry: HTMLButtonElement;
  /** While paused: carry on now. */
  resume: (() => void) | undefined;
  state: ItemState;
}

export interface UploadAreaOptions {
  readonly session: DropSession;
  readonly config: PublicConfig;
  /** A file finished uploading: the list should refresh. */
  readonly onUploaded: () => void;
  /**
   * Whether the key in the field is one the server accepted: called after each check, and with
   * false when the field is cleared or an upload is refused for its key (cover mode's "New drop
   * picture" shows while it's true, M13).
   */
  readonly onKeyState?: (valid: boolean) => void;
}

export interface UploadArea {
  readonly el: HTMLElement;
  /** Files are queued or uploading. */
  readonly busy: boolean;
  /** The upload key in the field (also used to delete files). */
  readonly key: string;
  /** Cancels every upload and removes page-wide listeners. */
  destroy(): void;
}

export function uploadArea(options: UploadAreaOptions): UploadArea {
  const { session, config } = options;
  const { limits } = config;

  // ── Upload key ──
  const keyInput = h('input', {
    type: 'password',
    name: 'upload-key',
    class: 'input input-mono',
    dir: 'ltr', // a key is Latin: it reads left to right on an Arabic page too
    autocomplete: 'off',
    autocapitalize: 'none',
    autocorrect: 'off',
    spellcheck: 'false',
    placeholder: strings.keyPlaceholder,
  });
  const forget = button(strings.forgetKey, { variant: 'ghost', size: 'sm' });
  const usePicture = button(icons.image(), {
    variant: 'ghost',
    size: 'icon',
    attrs: { 'aria-label': strings.usePicture, title: strings.usePicture },
  });
  const keyField = field(strings.keyLabel, keyInput, {
    hint: strings.keyHint,
    addon: h('div', { class: 'input-addons' }, usePicture, forget),
  });

  let checkSeq = 0;
  const showForget = (): void => {
    forget.hidden = loadUploadKey() === '';
  };

  const keyState = (valid: boolean): void => options.onKeyState?.(valid);

  const checkKey = (): void => {
    const key = keyInput.value.trim();
    const seq = ++checkSeq;
    const format = uploadKeyFormat(key);
    keyState(false);
    if (format === 'empty') {
      keyField.setMessage('');
      return;
    }
    // Anything but a well-formed key stays here: it may be a drop password pasted by mistake.
    const problem = keyFormatProblem(format);
    if (problem !== null) {
      keyField.setMessage(problem);
      return;
    }
    keyField.setMessage(strings.keyChecking, 'info');
    session.api.checkKey(key).then(
      (result) => {
        if (seq !== checkSeq) return;
        if (result.remainingLiveFiles < 1) {
          // The key is good, so it's kept, but it may store no more files (review M2).
          keyField.setMessage(strings.errors.QUOTA_KEY_LIVE);
        } else {
          keyField.setMessage(
            strings.keyOk(Math.min(result.remainingDailyBytes, result.remainingLiveBytes)),
            'ok',
          );
        }
        saveUploadKey(key);
        showForget();
        keyState(true);
      },
      (err: unknown) => {
        if (seq !== checkSeq) return;
        keyField.setMessage(messageFor(err));
      },
    );
  };

  keyInput.addEventListener('change', checkKey);

  /** A key picture fills the field and is checked as a typed key; nothing else is sent. */
  const useKeyPicture = (file: File): void => {
    const seq = ++checkSeq;
    keyField.setMessage(strings.pictureReading, 'info');
    readPictureFile(file).then(
      (result) => {
        if (seq !== checkSeq) return;
        const problem = pictureFileProblem(result);
        if (problem !== null) keyField.setMessage(problem);
        else if (result.kind === 'drop') keyField.setMessage(strings.pictureIsDrop);
        else if (result.kind !== 'key') keyField.setMessage(strings.pictureNoKey);
        else {
          keyInput.value = result.key;
          checkKey();
        }
      },
      () => {
        if (seq === checkSeq) keyField.setMessage(strings.pictureUnreadable);
      },
    );
  };
  const keyPicker = pictureFileInput(useKeyPicture);
  keyField.el.append(keyPicker);
  usePicture.addEventListener('click', () => keyPicker.click());
  acceptDroppedFile(keyField.el, useKeyPicture);
  forget.addEventListener('click', () => {
    forgetUploadKey();
    checkSeq++;
    keyState(false);
    keyInput.value = '';
    keyField.setMessage('');
    showForget();
    toast(strings.keyForgotten);
    keyInput.focus();
  });

  // ── Batch options ──
  // Radio buttons rather than a <select>: every preset is one tap away, and WebKit reports its
  // <select> internals as inline-style CSP violations.
  const ttlName = uid('ttl');
  const ttlChoices = h(
    'div',
    { class: 'segmented' },
    ...limits.ttlChoicesSeconds.map((seconds) => {
      const radio = h('input', {
        type: 'radio',
        name: ttlName,
        value: String(seconds),
        class: 'segment-input',
      });
      radio.checked = seconds === limits.defaultTtlSeconds;
      return h(
        'label',
        { class: 'segment' },
        radio,
        h('span', { class: 'segment-label' }, strings.ttlOption(seconds)),
      );
    }),
  );
  const ttlField = h(
    'fieldset',
    { class: 'field fieldset' },
    h('legend', { class: 'label' }, strings.ttlLabel),
    ttlChoices,
  );
  const ttlSeconds = (): number => {
    const checked = ttlChoices.querySelector<HTMLInputElement>('input:checked');
    return checked ? Number(checked.value) : limits.defaultTtlSeconds;
  };
  const burnId = uid('burn');
  const burn = h('input', {
    type: 'checkbox',
    id: burnId,
    class: 'checkbox',
    name: 'burn',
    'aria-describedby': `${burnId}-hint`,
  });
  burn.checked = true;
  const burnField = h(
    'div',
    { class: 'field checkbox-field' },
    h('label', { class: 'checkbox-label', for: burnId }, burn, strings.burnLabel),
    h('p', { class: 'field-hint', id: `${burnId}-hint` }, strings.burnHint),
  );

  // ── Drop zone ──
  const picker = h('input', {
    type: 'file',
    multiple: '',
    class: 'visually-hidden',
    tabindex: '-1',
    'aria-hidden': 'true',
  });
  const browse = button([icons.upload(), strings.browse], {
    variant: 'outline',
    onClick: () => picker.click(),
  });
  const dropzone = h(
    'div',
    { class: 'dropzone' },
    h('p', { class: 'dropzone-title' }, strings.dropzone),
    h('p', { class: 'muted' }, strings.dropzoneOr),
    browse,
    h('p', { class: 'muted' }, strings.maxFileSize(limits.maxFileBytes)),
    picker,
  );
  picker.addEventListener('change', () => {
    if (picker.files) addFiles([...picker.files]);
    picker.value = '';
  });

  let dragDepth = 0;
  dropzone.addEventListener('dragenter', (event) => {
    event.preventDefault();
    dragDepth++;
    dropzone.classList.add('is-dragging');
  });
  dropzone.addEventListener('dragleave', () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) dropzone.classList.remove('is-dragging');
  });
  dropzone.addEventListener('dragover', (event) => {
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
  });
  dropzone.addEventListener('drop', (event) => {
    event.preventDefault();
    dragDepth = 0;
    dropzone.classList.remove('is-dragging');
    const files = event.dataTransfer?.files;
    if (files && files.length > 0) addFiles([...files]);
  });
  // A file dropped beside the zone must not make the browser navigate away from the drop.
  const swallow = (event: DragEvent): void => {
    if (!dropzone.contains(event.target as Node)) event.preventDefault();
  };
  document.addEventListener('dragover', swallow);
  document.addEventListener('drop', swallow);

  // ── Queue ──
  const queueList = h('ul', { class: 'upload-list', 'aria-label': strings.uploadTitle });
  const queue: QueueItem[] = [];
  let running = false;

  const setState = (item: QueueItem, state: ItemState, text: string): void => {
    item.state = state;
    item.el.dataset.state = state;
    item.status.textContent = text;
    item.cancel.hidden = state !== 'queued' && state !== 'running' && state !== 'paused';
    item.retry.hidden = state !== 'paused';
  };

  const makeItem = (file: File, key: string): QueueItem => {
    const name = displayName(file.name, strings.unreadableName);
    const nameEl = h('p', { class: 'file-name', dir: 'auto' });
    showFileName(nameEl, name);
    const status = h('p', { class: 'upload-status', 'aria-live': 'polite' });
    const progress = progressBar(name);
    const cancel = button(icons.x(), {
      variant: 'ghost',
      size: 'icon',
      attrs: { 'aria-label': strings.cancelUpload(name) },
    });
    const retry = button([icons.refresh(), strings.retry], {
      variant: 'outline',
      size: 'sm',
      attrs: { 'aria-label': strings.retryUpload(name) },
    });
    const el = h(
      'li',
      { class: 'upload-item' },
      h(
        'div',
        { class: 'upload-head' },
        nameEl,
        h('span', { class: 'file-size' }, strings.fileSize(file.size)),
        retry,
        cancel,
      ),
      progress,
      status,
    );
    const item: QueueItem = {
      file,
      key,
      ttlSeconds: ttlSeconds(),
      burn: burn.checked,
      controller: new AbortController(),
      el,
      status,
      progress,
      cancel,
      retry,
      resume: undefined,
      state: 'queued',
    };
    retry.addEventListener('click', () => item.resume?.());
    cancel.addEventListener('click', () => {
      if (item.state === 'queued') setState(item, 'cancelled', strings.uploadCancelled);
      item.controller.abort();
    });
    setState(item, 'queued', strings.uploadQueued);
    return item;
  };

  const fail = (item: QueueItem, err: unknown): void => {
    const message = messageFor(err);
    setState(item, 'failed', message);
    item.el.dataset.error = codeOf(err);
    if (err instanceof ApiClientError && KEY_ERRORS.has(err.code)) {
      keyField.setMessage(message);
      keyState(false);
    }
  };

  const pump = async (): Promise<void> => {
    if (running) return;
    running = true;
    const release = holdWakeLock();
    try {
      for (let item = nextQueued(); item; item = nextQueued()) {
        await uploadOne(item);
      }
    } finally {
      release();
      running = false;
    }
  };

  /**
   * The network is gone for longer than the retries last: wait until the browser is back online,
   * the user presses Retry, or (in case no `online` event comes, as after a Wi-Fi to mobile
   * handover) a periodic check while the browser believes it's online. Cancel ends the wait.
   */
  const pause = (item: QueueItem): Promise<void> =>
    new Promise((resolve) => {
      const { signal } = item.controller;
      const cleanup = (): void => {
        window.removeEventListener('online', resume);
        signal.removeEventListener('abort', cleanup);
        clearInterval(timer);
        item.resume = undefined;
      };
      const resume = (): void => {
        cleanup();
        setState(item, 'running', strings.uploadResuming);
        resolve();
      };
      const timer = setInterval(() => {
        if (navigator.onLine) resume();
      }, PAUSED_CHECK_MS);
      window.addEventListener('online', resume);
      signal.addEventListener('abort', cleanup, { once: true });
      item.resume = resume;
      setState(item, 'paused', strings.uploadPaused);
    });

  const nextQueued = (): QueueItem | undefined => queue.find((i) => i.state === 'queued');

  const uploadOne = async (item: QueueItem): Promise<void> => {
    setState(item, 'running', strings.uploadPreparing);
    try {
      await uploadFile(session, item.file, {
        key: item.key,
        ttlSeconds: item.ttlSeconds,
        burn: item.burn,
        signal: item.controller.signal,
        onStall: () => pause(item),
        onProgress: ({ sentBytes, totalBytes }) => {
          item.progress.value = totalBytes === 0 ? 0 : sentBytes / totalBytes;
          item.status.textContent = strings.uploadProgress(sentBytes, totalBytes);
        },
      });
      item.progress.value = 1;
      setState(item, 'done', strings.uploadDone);
      options.onUploaded();
    } catch (err) {
      if (item.controller.signal.aborted) setState(item, 'cancelled', strings.uploadCancelled);
      else fail(item, err);
    }
  };

  function addFiles(files: readonly File[]): void {
    if (files.length === 0) return;
    const key = keyInput.value.trim();
    const problem = keyFormatProblem(uploadKeyFormat(key));
    if (problem !== null) {
      keyField.setMessage(problem);
      keyInput.focus();
      return;
    }
    // A new batch clears the finished rows of the previous one.
    if (!busy()) {
      for (const item of queue.splice(0)) item.el.remove();
    }
    for (const file of files) {
      const item = makeItem(file, key);
      queue.push(item);
      queueList.append(item.el);
      if (file.size > limits.maxFileBytes) {
        fail(item, new ApiClientError('QUOTA_FILE_SIZE', 413, 'file too large'));
      }
    }
    void pump();
  }

  const busy = (): boolean =>
    queue.some((i) => i.state === 'queued' || i.state === 'running' || i.state === 'paused');

  // Start with the remembered key, checked right away.
  keyInput.value = loadUploadKey();
  showForget();
  if (keyInput.value !== '') checkKey();

  const el = h(
    'section',
    { class: 'card stack', 'aria-labelledby': 'upload-title', 'data-section': 'upload' },
    h('h2', { class: 'card-title', id: 'upload-title' }, strings.uploadTitle),
    keyField.el,
    ttlField,
    burnField,
    dropzone,
    queueList,
  );

  return {
    el,
    get busy() {
      return busy();
    },
    /** The key for deletes: only a well-formed one (otherwise the delete dialog asks). */
    get key() {
      const key = keyInput.value.trim();
      return uploadKeyFormat(key) === 'ok' ? key : '';
    },
    destroy() {
      checkSeq++;
      for (const item of queue) {
        if (item.state === 'queued') setState(item, 'cancelled', strings.uploadCancelled);
        item.controller.abort();
      }
      document.removeEventListener('dragover', swallow);
      document.removeEventListener('drop', swallow);
    },
  };
}
