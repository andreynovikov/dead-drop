/**
 * The drop's files, with names decrypted in the browser. Names are decrypted once per file and
 * cached; a name that fails to decrypt shows a placeholder instead of failing the list. Every name
 * is untrusted text: it is cleaned for display and only ever set as a text node.
 */
import type { FileInfo } from '../../../shared/contract.ts';
import { base64urlDecode } from '../../../shared/encoding.ts';
import { decryptMeta, type FileMeta } from '../core/crypto.ts';
import { displayName } from '../core/filename.ts';
import { formatBytes } from '../core/format.ts';
import type { DropSession } from '../core/session.ts';
import { button, icons } from './components.ts';
import { h, setChildren } from './dom.ts';
import { strings } from './strings.ts';

export interface FileListOptions {
  readonly session: DropSession;
  readonly onRefresh: () => void;
  readonly now?: () => number;
}

export interface FileListView {
  readonly el: HTMLElement;
  /** Re-renders from `session.files`. */
  update(): void;
  /** Shows or clears a status line (e.g. a failed refresh). */
  setStatus(text: string): void;
}

export function fileListView(options: FileListOptions): FileListView {
  const { session } = options;
  const now = options.now ?? Date.now;
  const metas = new Map<string, Promise<FileMeta | null>>();
  const names = new Map<string, FileMeta | null>();

  const refresh = button([icons.refresh(), h('span', { class: 'btn-label' }, strings.refresh)], {
    variant: 'outline',
    size: 'sm',
    attrs: { 'aria-label': strings.refreshList },
    onClick: () => options.onRefresh(),
  });
  const status = h('p', { class: 'muted list-status', role: 'status' });
  const list = h('ul', { class: 'file-list', 'aria-labelledby': 'files-title' });
  const empty = h('p', { class: 'muted empty' }, strings.noFiles);

  const metaOf = (file: FileInfo): Promise<FileMeta | null> => {
    let pending = metas.get(file.id);
    if (!pending) {
      pending = decryptMeta(session.keys, base64urlDecode(file.fileSalt), file.meta).then(
        (meta) => meta,
        () => null,
      );
      pending.then((meta) => names.set(file.id, meta));
      metas.set(file.id, pending);
    }
    return pending;
  };

  const nameText = (meta: FileMeta | null): string =>
    meta ? displayName(meta.name, strings.unreadableName) : strings.unreadableName;

  const row = (file: FileInfo): HTMLElement => {
    const name = h('p', { class: 'file-name', dir: 'auto' });
    const known = names.get(file.id);
    if (known !== undefined) {
      name.textContent = nameText(known);
    } else {
      name.textContent = '…';
      name.setAttribute('aria-busy', 'true');
      void metaOf(file).then((meta) => {
        name.textContent = nameText(meta);
        name.removeAttribute('aria-busy');
      });
    }
    return h(
      'li',
      { class: 'file-row' },
      h('span', { class: 'file-icon' }, icons.file()),
      h(
        'div',
        { class: 'file-main' },
        name,
        h(
          'p',
          { class: 'file-meta' },
          `${formatBytes(file.size)} · ${strings.expiresIn(file.expiresAt - now())}`,
        ),
      ),
    );
  };

  const update = (): void => {
    // A claimed burn file is about to be deleted: it is no longer available to anyone.
    const files = session.files.filter((f) => !f.claimed).sort((a, b) => b.createdAt - a.createdAt);
    const ids = new Set(files.map((f) => f.id));
    for (const id of metas.keys()) {
      if (!ids.has(id)) {
        metas.delete(id);
        names.delete(id);
      }
    }
    setChildren(list, ...files.map(row));
    list.hidden = files.length === 0;
    empty.hidden = files.length > 0;
  };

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
  );
  update();

  return {
    el,
    update,
    setStatus(text) {
      status.textContent = text;
    },
  };
}
