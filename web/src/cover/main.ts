/**
 * The cover page (M13): with DD_COVER=on the site's root serves this image compressor instead of
 * the app. Every picture is read first. One that isn't ours, which is every picture but ours, is
 * compressed in the page and nothing is sent. A picture of ours opens its drop's session or checks
 * its key (open.ts); when that lets the browser in, the reply has set the cover cookie, and the
 * page loads the app (served as COVER_APP_SCRIPT, M14, and only to that cookie) and hands it what
 * it opened. A miss gives the compressor's result, as any picture does; a request that failed asks
 * to try again. The config comes in the page's settings element (settings.ts).
 *
 * Nothing this page loads names the project, and the build checks it (scripts/cover-check.ts): it
 * imports none of the app's UI but the DOM helper and the worker solver, which name nothing.
 */
import { COVER_APP_SCRIPT, COVER_SETTINGS_META } from '../../../shared/contract.ts';
import {
  MAX_PICTURE_BYTES,
  type PictureBits,
  pictureReadSize,
  readPictureBits,
} from '../../../shared/picture.ts';
import { formatBytes } from '../core/format.ts';
import { directionOf, pickLocale } from '../core/locale.ts';
import { h, setChildren } from '../ui/dom.ts';
import { workerSolver } from '../ui/worker-solver.ts';
import { compressedName, compressImage, type Quality } from './compress.ts';
import type { CoverEntry } from './handoff.ts';
import { openPicture } from './open.ts';
import { readSettings } from './settings.ts';
import type { StartCovered } from './start.ts';
import { COVER_STRINGS } from './strings.ts';

const locale = pickLocale([...navigator.languages, navigator.language]);
const text = COVER_STRINGS[locale];

/** The site's root: the cover is served there only (DD_COVER refuses DD_BASE_PATH). */
const ROOT = new URL('./', import.meta.url).href;
const solvePow = workerSolver(new URL('worker.js', ROOT).href);
const settings = readSettings(
  document.querySelector(`meta[name="${COVER_SETTINGS_META}"]`)?.getAttribute('content'),
);

/** What a picture of ours holds, read from the pixels as the app reads it (M12), or null. */
function readBits(bitmap: ImageBitmap): PictureBits | null {
  const size = pictureReadSize(bitmap.width, bitmap.height);
  if (!size) return null;
  const canvas = h('canvas', { width: String(size.width), height: String(size.height) });
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) return null;
  context.imageSmoothingEnabled = true;
  context.imageSmoothingQuality = 'high';
  context.drawImage(bitmap, 0, 0, size.width, size.height);
  try {
    return readPictureBits(context.getImageData(0, 0, size.width, size.height));
  } catch {
    return null; // a browser that won't read pixels back (Tor Browser, until allowed)
  }
}

/** Loads the app and hands it the page. Throws if it doesn't load (no cookie stored). */
async function enterApp(root: HTMLElement, entry: CoverEntry): Promise<void> {
  const app: unknown = await import(new URL(COVER_APP_SCRIPT, ROOT).href);
  const start =
    typeof app === 'object' && app !== null && 'startCovered' in app ? app.startCovered : null;
  if (typeof start !== 'function') throw new Error('not loaded');
  await (start as StartCovered)(root, entry, { solvePow });
}

function save(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const link = h('a', { href: url, download: name, hidden: '' });
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

function start(root: HTMLElement): void {
  document.documentElement.lang = locale;
  document.documentElement.dir = directionOf(locale);
  document.title = text.title;

  const input = h('input', {
    type: 'file',
    accept: 'image/*',
    class: 'visually-hidden',
    tabindex: '-1',
    'aria-hidden': 'true',
  });
  const choose = h('button', { type: 'button', class: 'button button-primary' }, text.choose);
  const zone = h(
    'div',
    { class: 'zone' },
    h('p', { class: 'zone-title' }, text.dropHere),
    h('p', { class: 'muted' }, text.or),
    choose,
    input,
  );

  const labels: Readonly<Record<Quality, string>> = {
    small: text.qualitySmall,
    balanced: text.qualityBalanced,
    high: text.qualityHigh,
  };
  const choices = h(
    'div',
    { class: 'choices' },
    ...(Object.keys(labels) as Quality[]).map((quality) => {
      const radio = h('input', { type: 'radio', name: 'quality', value: quality });
      radio.checked = quality === 'balanced';
      return h('label', { class: 'choice' }, radio, h('span', {}, labels[quality]));
    }),
  );
  const qualityField = h('fieldset', { class: 'quality' }, h('legend', {}, text.quality), choices);
  const quality = (): Quality =>
    (choices.querySelector<HTMLInputElement>('input:checked')?.value as Quality) ?? 'balanced';

  const status = h('p', { class: 'status', role: 'status' });
  const before = h('dd', { 'data-size': 'before' });
  const after = h('dd', { 'data-size': 'after' });
  const saving = h('p', { class: 'saving' });
  const saveButton = h('button', { type: 'button', class: 'button button-primary' }, text.save);
  const result = h(
    'section',
    { class: 'result', hidden: '', 'aria-live': 'polite' },
    h(
      'div',
      {},
      h(
        'dl',
        { class: 'sizes' },
        h('div', {}, h('dt', {}, text.before), before),
        h('div', {}, h('dt', {}, text.after), after),
      ),
      saving,
    ),
    saveButton,
  );

  const showStatus = (message: string, tone: 'busy' | 'error'): void => {
    status.dataset.tone = tone;
    if (tone === 'busy') setChildren(status, h('span', { class: 'spinner' }), message);
    else setChildren(status, message);
  };

  /** The picture being worked on, kept to compress again at another quality. */
  let current: { readonly bitmap: ImageBitmap; readonly file: File } | undefined;
  let output: { readonly blob: Blob; readonly name: string } | undefined;
  let busy = false;

  const setBusy = (value: boolean): void => {
    busy = value;
    choose.disabled = value;
    for (const radio of choices.querySelectorAll('input')) radio.disabled = value;
  };

  const compressCurrent = async (): Promise<void> => {
    if (!current) return;
    const { bitmap, file } = current;
    let blob: Blob;
    try {
      blob = await compressImage(bitmap, quality());
    } catch {
      showStatus(text.unreadable, 'error');
      return;
    }
    output = { blob, name: compressedName(file.name) };
    before.textContent = formatBytes(file.size, locale);
    after.textContent = formatBytes(blob.size, locale);
    const smaller = blob.size < file.size;
    saving.dataset.tone = smaller ? 'smaller' : 'same';
    saving.textContent = smaller ? text.smaller(1 - blob.size / file.size) : text.notSmaller;
    setChildren(status);
    result.hidden = false;
  };

  const take = async (file: File): Promise<void> => {
    if (busy) return;
    setBusy(true);
    result.hidden = true;
    // The last image goes, whatever comes of this one: a quality change mustn't bring it back.
    current?.bitmap.close();
    current = undefined;
    output = undefined;
    showStatus(text.processing, 'busy');
    try {
      if (!file.type.startsWith('image/')) {
        showStatus(text.notImage, 'error');
        return;
      }
      let bitmap: ImageBitmap;
      try {
        bitmap = await createImageBitmap(file);
      } catch {
        showStatus(text.unreadable, 'error');
        return;
      }
      const bits = file.size <= MAX_PICTURE_BYTES ? readBits(bitmap) : null;
      if (bits) {
        try {
          if (!settings) throw new Error('the page carries no settings');
          const entry = await openPicture(bits, { root: ROOT, config: settings, solvePow });
          if (entry) {
            bitmap.close();
            await enterApp(root, entry);
            return;
          }
        } catch {
          bitmap.close();
          showStatus(text.failed, 'error');
          return;
        }
      }
      current = { bitmap, file };
      await compressCurrent();
    } finally {
      setBusy(false);
    }
  };

  choose.addEventListener('click', () => input.click());
  input.addEventListener('change', () => {
    const file = input.files?.[0];
    input.value = '';
    if (file) void take(file);
  });
  choices.addEventListener('change', () => {
    if (busy || !current) return;
    setBusy(true);
    void compressCurrent().finally(() => setBusy(false));
  });
  saveButton.addEventListener('click', () => {
    if (output) save(output.blob, output.name);
  });

  let depth = 0;
  const hasFiles = (event: DragEvent): boolean =>
    event.dataTransfer?.types.includes('Files') === true;
  zone.addEventListener('dragenter', (event) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    depth++;
    zone.classList.add('is-dragging');
  });
  zone.addEventListener('dragleave', () => {
    depth = Math.max(0, depth - 1);
    if (depth === 0) zone.classList.remove('is-dragging');
  });
  zone.addEventListener('dragover', (event) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
  });
  zone.addEventListener('drop', (event) => {
    depth = 0;
    zone.classList.remove('is-dragging');
    const file = event.dataTransfer?.files[0];
    if (!file) return;
    event.preventDefault();
    void take(file);
  });

  root.replaceChildren(
    h(
      'header',
      { class: 'tool-header' },
      h('img', { src: new URL('icon.svg', ROOT).href, alt: '' }),
      h(
        'div',
        {},
        h('h1', { class: 'tool-title' }, text.title),
        h('p', { class: 'tool-intro' }, text.intro),
      ),
    ),
    h('div', { class: 'panel' }, zone, qualityField, status, result),
  );
  root.dataset.ready = 'true';
}

const root = document.getElementById('tool');
if (root) start(root);
