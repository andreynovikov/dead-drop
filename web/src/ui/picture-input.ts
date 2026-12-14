/**
 * Reading a picture the user chose or dropped (M12): image files only, at most MAX_PICTURE_BYTES,
 * decoded by the browser, drawn onto a canvas at READ_TILE_PX a tile, and read by the pure decoder
 * in shared/picture.ts. Nothing about the picture leaves the page, and nothing is sent when it
 * isn't one of ours.
 *
 * Reading a canvas back is what fingerprinting protection (Safari's private browsing, Brave,
 * Firefox's resistFingerprinting) adds noise to, far below the gap between levels. Tor Browser
 * asks first, and until it is allowed no picture reads as ours.
 */
import { MAX_PICTURE_BYTES, pictureReadSize } from '../../../shared/picture.ts';
import { type PictureReading, readPictureSecret } from '../core/picture.ts';
import { h } from './dom.ts';
import { strings } from './i18n/index.ts';

export type PictureResult =
  | PictureReading
  | { readonly kind: 'not-image' }
  | { readonly kind: 'too-large' }
  /** An image the browser can't decode (HEIC outside Safari, a damaged file). */
  | { readonly kind: 'unreadable' };

/** The file input behind a "Use a picture" button: one image, never shown. */
export function pictureFileInput(onFile: (file: File) => void): HTMLInputElement {
  const input = h('input', {
    type: 'file',
    accept: 'image/*',
    class: 'visually-hidden',
    tabindex: '-1',
    'aria-hidden': 'true',
  });
  input.addEventListener('change', () => {
    const file = input.files?.[0];
    input.value = '';
    if (file) onFile(file);
  });
  return input;
}

/** What a picture file holds. */
export async function readPictureFile(file: Blob): Promise<PictureResult> {
  if (!file.type.startsWith('image/')) return { kind: 'not-image' };
  if (file.size > MAX_PICTURE_BYTES) return { kind: 'too-large' };
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    return { kind: 'unreadable' };
  }
  try {
    const size = pictureReadSize(bitmap.width, bitmap.height);
    if (!size) return { kind: 'none' };
    const canvas = h('canvas', { width: String(size.width), height: String(size.height) });
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) return { kind: 'unreadable' };
    context.imageSmoothingEnabled = true;
    context.imageSmoothingQuality = 'high';
    context.drawImage(bitmap, 0, 0, size.width, size.height);
    return readPictureSecret(context.getImageData(0, 0, size.width, size.height));
  } finally {
    bitmap.close();
  }
}

/** Why a file couldn't be read as a picture, or null when it could (whatever it held). */
export function pictureFileProblem(result: PictureResult): string | null {
  if (result.kind === 'not-image') return strings.pictureNotImage;
  if (result.kind === 'too-large') return strings.pictureTooLarge;
  if (result.kind === 'unreadable') return strings.pictureUnreadable;
  return null;
}

/**
 * Makes `target` take a dropped file: `onFile` gets the first one, and the class `is-dragging`
 * marks the target while a drag with files is over it. A drop elsewhere is left to the browser.
 */
export function acceptDroppedFile(target: HTMLElement, onFile: (file: File) => void): void {
  let depth = 0;
  const hasFiles = (event: DragEvent): boolean =>
    event.dataTransfer?.types.includes('Files') === true;
  target.addEventListener('dragenter', (event) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    depth++;
    target.classList.add('is-dragging');
  });
  target.addEventListener('dragleave', () => {
    depth = Math.max(0, depth - 1);
    if (depth === 0) target.classList.remove('is-dragging');
  });
  target.addEventListener('dragover', (event) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
  });
  target.addEventListener('drop', (event) => {
    depth = 0;
    target.classList.remove('is-dragging');
    const file = event.dataTransfer?.files[0];
    if (!file) return;
    event.preventDefault();
    onFile(file);
  });
}
