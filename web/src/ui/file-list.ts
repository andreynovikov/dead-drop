/**
 * The drop's files, with names decrypted in the browser, and what can be done with them:
 * download (one, or all in turn), and delete (one, or all) with an upload key (decision 19).
 * Names are decrypted once per file and cached; a name that fails to decrypt shows a placeholder.
 * Every name is untrusted text: it is cleaned for display and only ever set as a text node.
 * Rows are kept across refreshes, so a download in progress keeps its progress bar.
 */
import type { FileInfo } from '../../../shared/contract.ts';
import { base64urlDecode } from '../../../shared/encoding.ts';
import { decryptMeta, type FileMeta } from '../core/crypto.ts';
import { type DownloadSink, downloadFile, type SinkFactory } from '../core/download.ts';
import { displayName } from '../core/filename.ts';
import type { DropSession } from '../core/session.ts';
import { uploadKeyFormat } from '../core/upload-key.ts';
import {
  badge,
  button,
  confirmDialog,
  field,
  icons,
  progressBar,
  showFileName,
  toast,
} from './components.ts';
import { h, setChildren } from './dom.ts';
import { codeOf, isAbort, keyFormatProblem, messageFor } from './errors.ts';
import { strings } from './i18n/index.ts';
import { acceptKeyPicture, keyPictureButton } from './picture-input.ts';
import { SavingBlobSink } from './saver.ts';
import { DownloadEndedByBrowser } from './stream-download.ts';
import { holdWakeLock } from './wake-lock.ts';

export interface FileListOptions {
  readonly session: DropSession;
  readonly openSink: SinkFactory;
  /** Deleting needs an upload key, so only a server that takes uploads offers it. */
  readonly canDelete: boolean;
  /** The upload key typed in the upload area, if any. */
  readonly currentKey: () => string;
  readonly onRefresh: () => void;
  /** Files changed here (deleted, or burned by a download): refresh the list. */
  readonly onChange: () => void;
  /** A download started or ended: `busy` may have changed. */
  readonly onBusyChange?: () => void;
  readonly now?: () => number;
}

export interface FileListView {
  readonly el: HTMLElement;
  /** Downloads are running. */
  readonly busy: boolean;
  /** Re-renders from `session.files`. */
  update(): void;
  /** Shows or clears a status line (e.g. a failed refresh). */
  setStatus(text: string): void;
  /** Cancels every download. */
  destroy(): void;
}

/** `kept`: a burned file saved through a Blob, which the page keeps for "Save again" (review M1). */
type RowState = 'idle' | 'downloading' | 'done' | 'failed' | 'kept';

interface Row {
  file: FileInfo;
  label: string;
  controller: AbortController | undefined;
  /** The file's Blob, kept after it burned until the user dismisses it. */
  kept: SavingBlobSink | undefined;
  readonly el: HTMLLIElement;
  readonly name: HTMLElement;
  readonly details: HTMLElement;
  readonly progress: HTMLProgressElement;
  readonly status: HTMLElement;
  readonly download: HTMLButtonElement;
  readonly cancel: HTMLButtonElement;
  readonly remove: HTMLButtonElement | null;
  readonly again: HTMLButtonElement;
  readonly dismiss: HTMLButtonElement;
}

/** Errors meaning the file is gone: the list is out of date. */
const GONE_CODES: ReadonlySet<string> = new Set(['GONE', 'NOT_FOUND']);

export function fileListView(options: FileListOptions): FileListView {
  const { session } = options;
  const now = options.now ?? Date.now;
  const metas = new Map<string, Promise<FileMeta | null>>();
  const rows = new Map<string, Row>();
  const rowOf = new WeakMap<Element, Row>();

  const status = h('p', { class: 'muted list-status', role: 'status' });
  const list = h('ul', { class: 'file-list', 'aria-labelledby': 'files-title' });
  const empty = h('p', { class: 'muted empty' }, strings.noFiles);

  // ── Names ──

  // By ID, salt and meta: a server that put another file's salt and meta behind an ID would
  // otherwise leave the old name on a row whose download saves the other file (review I2).
  const metaKey = (file: FileInfo): string => `${file.id} ${file.fileSalt} ${file.meta}`;

  const metaOf = (file: FileInfo): Promise<FileMeta | null> => {
    const key = metaKey(file);
    let pending = metas.get(key);
    if (!pending) {
      pending = decryptMeta(session.keys, base64urlDecode(file.fileSalt), file.meta).then(
        (meta) => meta,
        () => null,
      );
      metas.set(key, pending);
    }
    return pending;
  };

  /** Names the row after its file, unless its salt or meta changed again in the meantime. */
  const label = (row: Row): void => {
    const key = metaKey(row.file);
    void metaOf(row.file).then((meta) => {
      if (metaKey(row.file) === key) setLabel(row, meta);
    });
  };

  const setLabel = (row: Row, meta: FileMeta | null): void => {
    row.label = meta ? displayName(meta.name, strings.unreadableName) : strings.unreadableName;
    showFileName(row.name, row.label);
    row.name.removeAttribute('aria-busy');
    row.download.setAttribute('aria-label', strings.downloadFile(row.label));
    row.cancel.setAttribute('aria-label', strings.cancelDownload(row.label));
    row.remove?.setAttribute('aria-label', strings.deleteFile(row.label));
    row.again.setAttribute('aria-label', strings.saveAgainFile(row.label));
    row.dismiss.setAttribute('aria-label', strings.dismissFile(row.label));
  };

  // ── Rows ──

  const setState = (row: Row, state: RowState, text = ''): void => {
    row.el.dataset.state = state;
    if (state !== 'failed') delete row.el.dataset.error;
    row.status.textContent = text;
    row.progress.hidden = state !== 'downloading';
    row.download.hidden = state === 'downloading' || state === 'kept';
    row.cancel.hidden = state !== 'downloading';
    if (row.remove) row.remove.hidden = state === 'kept';
    row.again.hidden = state !== 'kept';
    row.dismiss.hidden = state !== 'kept';
  };

  const renderDetails = (row: Row): void => {
    const { file } = row;
    setChildren(
      row.details,
      h(
        'span',
        {},
        `${strings.fileSize(file.size)} · ${strings.expiresIn(file.expiresAt - now())}`,
      ),
      file.burn
        ? badge([icons.flame(), strings.burnBadge], 'outline')
        : badge([icons.clock(), strings.keepBadge], 'secondary'),
    );
  };

  const createRow = (file: FileInfo): Row => {
    const name = h('p', { class: 'file-name', dir: 'auto', 'aria-busy': 'true' }, '…');
    const download = button(
      [icons.download(), h('span', { class: 'label-wide' }, strings.download)],
      { variant: 'outline', size: 'sm', attrs: { 'data-action': 'download' } },
    );
    const cancel = button(icons.x(), { variant: 'ghost', size: 'icon' });
    const again = button(
      [icons.download(), h('span', { class: 'label-wide' }, strings.saveAgain)],
      {
        variant: 'outline',
        size: 'sm',
        attrs: { 'data-action': 'save-again' },
      },
    );
    const dismiss = button(icons.x(), {
      variant: 'ghost',
      size: 'icon',
      attrs: { 'data-action': 'dismiss', title: strings.dismiss },
    });
    const remove = options.canDelete
      ? button(icons.trash(), {
          variant: 'ghost',
          size: 'icon',
          attrs: { class: 'btn btn-ghost btn-size-icon btn-danger', 'data-action': 'delete' },
        })
      : null;
    const row: Row = {
      file,
      label: '…',
      controller: undefined,
      kept: undefined,
      name,
      details: h('p', { class: 'file-meta' }),
      progress: progressBar(strings.download),
      status: h('p', { class: 'file-status', 'aria-live': 'polite' }),
      download,
      cancel,
      remove,
      again,
      dismiss,
      el: h('li', { class: 'file-row' }),
    };
    row.el.append(
      h('span', { class: 'file-icon' }, icons.file()),
      h('div', { class: 'file-main' }, name, row.details, row.progress, row.status),
      h('div', { class: 'file-actions' }, download, cancel, again, remove, dismiss),
    );
    rowOf.set(row.el, row);
    download.addEventListener('click', () => void downloadRow(row));
    cancel.addEventListener('click', () => row.controller?.abort());
    remove?.addEventListener('click', () => void deleteRow(row));
    again.addEventListener('click', () => row.kept?.save());
    dismiss.addEventListener('click', () => {
      row.kept = undefined; // the Blob goes with the row
      forget(row);
      update();
    });
    setState(row, 'idle');
    label(row);
    return row;
  };

  // ── Downloading ──

  const downloadRow = async (row: Row): Promise<void> => {
    if (row.controller || row.kept) return;
    const controller = new AbortController();
    row.controller = controller;
    row.progress.value = 0;
    setState(row, 'downloading', strings.downloadStarting);
    options.onBusyChange?.();
    let sink: DownloadSink | undefined;
    const openSink: SinkFactory = async (meta, file) => {
      sink = await options.openSink(meta, file);
      return sink;
    };
    const release = holdWakeLock();
    try {
      const result = await downloadFile(session, row.file, openSink, {
        signal: controller.signal,
        onProgress: ({ receivedBytes, totalBytes }) => {
          row.progress.value = totalBytes === 0 ? 1 : receivedBytes / totalBytes;
          row.status.textContent = strings.downloadProgress(receivedBytes, totalBytes);
        },
      });
      setState(row, 'done', strings.downloaded);
      if (result.claimed) {
        // Burned: it disappears from the list with the next refresh, unless the page saved it
        // through a Blob. Then it stays, with "Save again", until dismissed.
        if (sink instanceof SavingBlobSink) {
          row.kept = sink;
          setState(row, 'kept', strings.keptOnPage);
          // No expiry or burn badge: it's gone from the drop.
          setChildren(row.details, h('span', {}, strings.fileSize(row.file.size)));
        }
        toast(strings.downloadedBurned(row.label), 'success');
        options.onChange();
      }
    } catch (err) {
      if (controller.signal.aborted || isAbort(err)) {
        setState(row, 'idle', strings.downloadCancelled);
      } else if (err instanceof DownloadEndedByBrowser) {
        // Cancelled in the browser, or refused by it: the page can't tell which, so it says both.
        setState(row, 'idle', strings.downloadEndedByBrowser);
      } else {
        setState(row, 'failed', messageFor(err));
        row.el.dataset.error = codeOf(err);
        if (GONE_CODES.has(codeOf(err))) options.onChange();
      }
    } finally {
      release();
      row.controller = undefined;
      // The file left the list while it downloaded: its row stayed for the progress bar.
      if (!row.kept && !session.files.some((f) => f.id === row.file.id && !f.claimed)) forget(row);
      options.onBusyChange?.();
    }
  };

  let downloadingAll: AbortController | undefined;
  const downloadAll = button([icons.download(), strings.downloadAll], { variant: 'outline' });
  downloadAll.addEventListener('click', async () => {
    if (downloadingAll) {
      downloadingAll.abort();
      return;
    }
    const run = new AbortController();
    downloadingAll = run;
    downloadAll.replaceChildren(icons.x(), strings.stopDownloads);
    // One file at a time (decision 20); a file that fails doesn't stop the others.
    for (const row of visibleRows()) {
      if (run.signal.aborted) break;
      if (row.controller || row.kept || !rows.has(row.file.id)) continue;
      const stop = (): void => row.controller?.abort();
      run.signal.addEventListener('abort', stop);
      await downloadRow(row);
      run.signal.removeEventListener('abort', stop);
    }
    downloadingAll = undefined;
    downloadAll.replaceChildren(icons.download(), strings.downloadAll);
  });

  // ── Deleting ──

  /**
   * The key to delete with: the one in the upload area, or one typed into the dialog or read
   * from a key picture there.
   */
  const keyPrompt = (): {
    content: HTMLElement | null;
    key: () => string;
    check: () => boolean;
  } => {
    const known = options.currentKey();
    if (known !== '') return { content: null, key: () => known, check: () => true };
    const input = h('input', {
      type: 'password',
      class: 'input input-mono',
      dir: 'ltr', // a key is Latin: it reads left to right on an Arabic page too
      autocomplete: 'off',
      autocapitalize: 'none',
      spellcheck: 'false',
      placeholder: strings.keyPlaceholder,
    });
    const usePicture = keyPictureButton();
    const keyField = field(strings.keyLabel, input, {
      hint: strings.deleteKeyHint,
      addon: h('div', { class: 'input-addons' }, usePicture),
    });
    // A key picture fills the field, as it fills the upload area's (M12); a key typed while one
    // is read wins over it.
    let pictureSeq = 0;
    input.addEventListener('input', () => pictureSeq++);
    acceptKeyPicture({
      field: keyField,
      button: usePicture,
      start: () => {
        const seq = ++pictureSeq;
        return () => seq === pictureSeq;
      },
      onKey: (key) => {
        input.value = key;
        keyField.setMessage('');
      },
    });
    return {
      content: keyField.el,
      key: () => input.value.trim(),
      check: () => {
        const format = uploadKeyFormat(input.value);
        if (format === 'ok') return true;
        keyField.setMessage(
          format === 'empty' ? strings.deleteKeyNeeded : (keyFormatProblem(format) ?? ''),
        );
        input.focus();
        return false;
      },
    };
  };

  const deleteRow = async (row: Row): Promise<void> => {
    if (!row.remove) return;
    const prompt = keyPrompt();
    const confirmed = await confirmDialog({
      title: strings.deleteTitle(row.label),
      body: strings.deleteBody,
      confirm: strings.deleteConfirm,
      destructive: true,
      content: prompt.content,
      beforeConfirm: prompt.check,
    });
    if (!confirmed) return;
    row.remove.disabled = true;
    try {
      await session.deleteFile(prompt.key(), row.file.id);
      toast(strings.deleted(row.label), 'success');
      options.onChange();
    } catch (err) {
      toast(messageFor(err), 'error');
      if (GONE_CODES.has(codeOf(err))) options.onChange();
    } finally {
      row.remove.disabled = false;
    }
  };

  const deleteAll = options.canDelete
    ? button([icons.trash(), strings.deleteAll], {
        variant: 'outline',
        attrs: { class: 'btn btn-outline btn-size-default btn-danger' },
      })
    : null;
  deleteAll?.addEventListener('click', async () => {
    const count = visibleRows().filter((row) => !row.kept).length;
    const prompt = keyPrompt();
    const confirmed = await confirmDialog({
      title: strings.deleteAllTitle,
      body: strings.deleteAllBody(count),
      confirm: strings.deleteAllConfirm,
      destructive: true,
      content: prompt.content,
      beforeConfirm: prompt.check,
    });
    if (!confirmed) return;
    deleteAll.disabled = true;
    try {
      const deleted = await session.deleteAll(prompt.key());
      toast(strings.deletedAll(deleted), 'success');
      options.onChange();
    } catch (err) {
      toast(messageFor(err), 'error');
    } finally {
      deleteAll.disabled = false;
    }
  });

  // ── Rendering ──

  const visibleRows = (): Row[] =>
    [...list.children].flatMap((el) => {
      const row = rowOf.get(el);
      return row ? [row] : [];
    });

  const forget = (row: Row): void => {
    rows.delete(row.file.id);
    metas.delete(metaKey(row.file));
    row.el.remove();
  };

  const footer = h('div', { class: 'actions list-actions' }, downloadAll, deleteAll);

  const update = (): void => {
    // A claimed burn file is about to be deleted: it is no longer available to anyone.
    const files = session.files.filter((f) => !f.claimed).sort((a, b) => b.createdAt - a.createdAt);
    const ids = new Set(files.map((f) => f.id));
    for (const row of rows.values()) {
      if (!ids.has(row.file.id) && !row.controller && !row.kept) forget(row);
    }
    const ordered = files.map((file) => {
      let row = rows.get(file.id);
      if (!row) {
        row = createRow(file);
        rows.set(file.id, row);
      }
      const changed = metaKey(row.file) !== metaKey(file);
      if (changed) metas.delete(metaKey(row.file));
      row.file = file;
      if (changed) label(row);
      renderDetails(row);
      return row.el;
    });
    // Files that left the list mid-download stay at the end until their download ends, and kept
    // ones until they are dismissed.
    for (const row of rows.values()) if (!ids.has(row.file.id)) ordered.push(row.el);
    const current = [...list.children];
    if (current.length !== ordered.length || current.some((el, i) => el !== ordered[i])) {
      list.replaceChildren(...ordered);
    }
    list.hidden = ordered.length === 0;
    footer.hidden = files.length === 0;
    empty.hidden = ordered.length > 0;
  };

  const refresh = button([icons.refresh(), strings.refresh], {
    variant: 'outline',
    size: 'sm',
    attrs: { 'aria-label': strings.refreshList },
    onClick: () => options.onRefresh(),
  });

  const el = h(
    'section',
    { class: 'card stack', 'aria-labelledby': 'files-title', 'data-section': 'files' },
    h(
      'div',
      { class: 'card-header' },
      h('h2', { class: 'card-title', id: 'files-title' }, strings.filesTitle),
      refresh,
    ),
    status,
    list,
    empty,
    footer,
  );
  update();

  return {
    el,
    get busy() {
      return [...rows.values()].some((r) => r.controller !== undefined);
    },
    update,
    setStatus(text) {
      status.textContent = text;
    },
    destroy() {
      downloadingAll?.abort();
      for (const row of rows.values()) row.controller?.abort();
    },
  };
}
