/** Reusable pieces styled after shadcn/ui: buttons, fields, progress, badges, toasts, dialogs. */
import { nameDirection, splitExtension } from '../core/filename.ts';
import { type Child, h, setChildren, svg, uid } from './dom.ts';
import { strings } from './i18n/index.ts';

export type ButtonVariant = 'primary' | 'secondary' | 'outline' | 'ghost' | 'destructive' | 'link';

export interface ButtonOptions {
  readonly variant?: ButtonVariant;
  readonly type?: 'button' | 'submit';
  readonly size?: 'default' | 'sm' | 'icon';
  readonly attrs?: Readonly<Record<string, string>>;
  readonly onClick?: (event: MouseEvent) => void;
}

export function button(content: Child | readonly Child[], options: ButtonOptions = {}) {
  const { variant = 'primary', type = 'button', size = 'default' } = options;
  const children = Array.isArray(content) ? content : [content as Child];
  const el = h(
    'button',
    { type, class: `btn btn-${variant} btn-size-${size}`, ...options.attrs },
    ...children,
  );
  if (options.onClick) el.addEventListener('click', options.onClick);
  return el;
}

// ─── Icons (simple strokes, currentColor) ─────────────────────────────────────

function icon(...paths: readonly string[]): SVGElement {
  return svg(
    'svg',
    {
      class: 'icon',
      viewBox: '0 0 24 24',
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': '2',
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
      'aria-hidden': 'true',
    },
    ...paths.map((d) => svg('path', { d })),
  );
}

export const icons = {
  upload: () => icon('M12 15V3', 'M7 8l5-5 5 5', 'M4 15v4a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-4'),
  download: () => icon('M12 3v12', 'M7 10l5 5 5-5', 'M4 15v4a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-4'),
  file: () => icon('M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z', 'M14 3v5h5'),
  lock: () => icon('M6 11h12v10H6z', 'M8 11V7a4 4 0 0 1 8 0v4'),
  check: () => icon('M5 12l5 5L20 7'),
  x: () => icon('M6 6l12 12', 'M18 6L6 18'),
  trash: () => icon('M4 7h16', 'M10 11v6', 'M14 11v6', 'M6 7l1 13h10l1-13', 'M9 7V4h6v3'),
  flame: () => icon('M12 3c1 4 5 6 5 11a5 5 0 0 1-10 0c0-3 2-4 2-7 1.5 1 2 2.5 2 4 1-1 1-4 1-8z'),
  clock: () => icon('M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z', 'M12 7v5l3 2'),
  eye: () =>
    icon('M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z', 'M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6z'),
  eyeOff: () =>
    icon(
      'M10.7 5.1A10 10 0 0 1 12 5c6.5 0 10 7 10 7a17 17 0 0 1-2.2 3.2',
      'M6.6 6.6A17 17 0 0 0 2 12s3.5 7 10 7a9.7 9.7 0 0 0 5.4-1.6',
      'M9.9 9.9a3 3 0 0 0 4.2 4.2',
      'M2 2l20 20',
    ),
  copy: () => icon('M9 9h11v11H9z', 'M5 15H4V4h11v1'),
  refresh: () => icon('M20 12a8 8 0 1 1-2.34-5.66', 'M20 4v5h-5'),
  image: () => icon('M4 5h16v14H4z', 'M4 16l5-5 4 4 2-2 5 5', 'M15 9h.01'),
} as const;

export function spinner(): HTMLElement {
  return h('span', { class: 'spinner', 'aria-hidden': 'true' });
}

// ─── Form fields ──────────────────────────────────────────────────────────────

export interface Field {
  readonly el: HTMLElement;
  readonly id: string;
  /** Shows a message under the control (an error turns the field red); empty text hides it. */
  setMessage(text: string, kind?: 'error' | 'ok' | 'info'): void;
}

/** A labelled control with a hint and a message line, wired up for screen readers. */
export function field(
  label: string,
  control: HTMLInputElement | HTMLSelectElement,
  options: { readonly hint?: string; readonly addon?: Child } = {},
): Field {
  const id = control.id || uid('field');
  control.id = id;
  const hintId = `${id}-hint`;
  const messageId = `${id}-message`;
  const message = h('p', { class: 'field-message', id: messageId, 'aria-live': 'polite' });
  control.setAttribute('aria-describedby', options.hint ? `${hintId} ${messageId}` : messageId);
  const el = h(
    'div',
    { class: 'field' },
    h('label', { class: 'label', for: id }, label),
    options.addon ? h('div', { class: 'input-group' }, control, options.addon) : control,
    options.hint ? h('p', { class: 'field-hint', id: hintId }, options.hint) : null,
    message,
  );
  return {
    el,
    id,
    setMessage(text, kind = 'error') {
      message.textContent = text;
      message.dataset.kind = text ? kind : '';
      if (kind === 'error' && text) control.setAttribute('aria-invalid', 'true');
      else control.removeAttribute('aria-invalid');
    },
  };
}

export function progressBar(label: string): HTMLProgressElement {
  return h('progress', { class: 'progress', max: '1', value: '0', 'aria-label': label });
}

/**
 * Shows a file name (from displayName) in `el` with its extension always in view: only the part
 * before it gives way to an ellipsis, and the whole name is the tooltip (review L7). Its direction
 * comes from the name (`nameDirection`); it lines up with the page's start side either way.
 */
export function showFileName(el: HTMLElement, name: string): void {
  const { base, extension } = splitExtension(name);
  el.replaceChildren(
    h('span', { class: 'file-name-base' }, base),
    ...(extension ? [h('span', { class: 'file-name-ext' }, extension)] : []),
  );
  el.title = name;
  el.dir = nameDirection(name);
}

export function badge(content: Child | readonly Child[], variant = 'secondary'): HTMLElement {
  const children = Array.isArray(content) ? content : [content as Child];
  return h('span', { class: `badge badge-${variant}` }, ...children);
}

/** A banner: `title` in bold, `body` below. */
export function alert(title: string, body: string, variant = 'info'): HTMLElement {
  return h(
    'div',
    { class: `alert alert-${variant}`, role: variant === 'error' ? 'alert' : 'status' },
    h('p', { class: 'alert-title' }, title),
    h('p', { class: 'alert-body' }, body),
  );
}

// ─── Toasts ───────────────────────────────────────────────────────────────────

const TOAST_MS = 5000;
let toaster: HTMLElement | undefined;

export function toast(message: string, kind: 'info' | 'success' | 'error' = 'info'): void {
  if (!toaster?.isConnected) {
    toaster = h('div', { class: 'toaster', 'aria-live': 'polite' });
    document.body.append(toaster);
  }
  const close = button(icons.x(), {
    variant: 'ghost',
    size: 'icon',
    attrs: { 'aria-label': strings.dismiss, class: 'btn btn-ghost btn-size-icon toast-close' },
  });
  const el = h(
    'div',
    { class: `toast toast-${kind}`, role: kind === 'error' ? 'alert' : 'status' },
    h('p', {}, message),
    close,
  );
  const remove = () => el.remove();
  close.addEventListener('click', remove);
  setTimeout(remove, kind === 'error' ? TOAST_MS * 2 : TOAST_MS);
  toaster.append(el);
}

/** Removes every toast: once a drop is locked, none may still name one of its files. */
export function clearToasts(): void {
  toaster?.replaceChildren();
}

// ─── Confirm dialog ───────────────────────────────────────────────────────────

export interface ConfirmOptions {
  readonly title: string;
  readonly body: string;
  readonly confirm: string;
  readonly destructive?: boolean;
  /** Extra content between the text and the buttons (e.g. a key field). */
  readonly content?: Child;
  /** Runs on confirm; return false to keep the dialog open (e.g. a field is invalid). */
  readonly beforeConfirm?: () => boolean;
}

/** A modal <dialog>. Resolves true on confirm, false on cancel or Escape. */
export function confirmDialog(options: ConfirmOptions): Promise<boolean> {
  const titleId = uid('dialog-title');
  const cancel = button(strings.cancel, { variant: 'outline' });
  const confirm = button(options.confirm, {
    variant: options.destructive ? 'destructive' : 'primary',
  });
  const dialog = h(
    'dialog',
    { class: 'dialog', 'aria-labelledby': titleId },
    h('h2', { class: 'dialog-title', id: titleId }, options.title),
    h('p', { class: 'dialog-body' }, options.body),
    options.content ?? null,
    h('div', { class: 'dialog-actions' }, cancel, confirm),
  );
  document.body.append(dialog);
  return new Promise((resolve) => {
    let result = false;
    cancel.addEventListener('click', () => dialog.close());
    confirm.addEventListener('click', () => {
      if (options.beforeConfirm && !options.beforeConfirm()) return;
      result = true;
      dialog.close();
    });
    dialog.addEventListener('close', () => {
      dialog.remove();
      resolve(result);
    });
    dialog.showModal();
    (options.destructive ? cancel : confirm).focus();
  });
}

/** Dismisses every open dialog, as Cancel would: once a drop is locked, none may act on it. */
export function closeDialogs(): void {
  for (const dialog of document.querySelectorAll<HTMLDialogElement>('dialog[open]')) {
    dialog.close();
  }
}

/** Replaces `el`'s content with a spinner and `label` while `busy`; restores it after. */
export function setBusy(el: HTMLButtonElement, busy: boolean, label?: string): void {
  if (busy === el.hasAttribute('aria-busy')) return;
  if (busy) {
    el.dataset.label = el.textContent ?? '';
    setChildren(el, spinner(), label ?? el.textContent ?? '');
    el.disabled = true;
    el.setAttribute('aria-busy', 'true');
  } else {
    setChildren(el, el.dataset.label ?? '');
    delete el.dataset.label;
    el.disabled = false;
    el.removeAttribute('aria-busy');
  }
}
