/**
 * Pictures in the page (M12): what one holds, as the page uses it, and the name a new drop picture
 * is saved under. The format itself, and reading the pixels, are in shared/picture.ts.
 */
import { type PixelImage, readPicture } from '../../../shared/picture.ts';
import { type CanonicalPassword, checkPassword } from './password.ts';
import { uploadKeyFormat } from './upload-key.ts';

export type PictureReading =
  | { readonly kind: 'drop'; readonly password: CanonicalPassword }
  | { readonly kind: 'key'; readonly key: string }
  /** Not one of ours: any photo, or one of ours cropped or edited past reading. */
  | { readonly kind: 'none' };

/** What the pixels of a picture (drawn as `pictureReadSize` says) hold. */
export function readPictureSecret(image: PixelImage): PictureReading {
  const secret = readPicture(image);
  if (secret?.kind === 'drop') {
    const check = checkPassword(secret.code);
    if (check.ok && check.kind === 'code') return { kind: 'drop', password: check.password };
  } else if (secret?.kind === 'key' && uploadKeyFormat(secret.key) === 'ok') {
    return { kind: 'key', key: secret.key };
  }
  return { kind: 'none' };
}

/**
 * A plain name for a new drop picture, in the form phones give images (`IMG_20261214_153012.png`,
 * local time), so nothing in it names the project.
 */
export function pictureFileName(date: Date): string {
  const two = (n: number): string => String(n).padStart(2, '0');
  const day = `${date.getFullYear()}${two(date.getMonth() + 1)}${two(date.getDate())}`;
  const time = `${two(date.getHours())}${two(date.getMinutes())}${two(date.getSeconds())}`;
  return `IMG_${day}_${time}.png`;
}
