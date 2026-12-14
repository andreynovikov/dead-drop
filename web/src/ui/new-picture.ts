/**
 * A new drop picture (M12): a generated code drawn as a picture, with the plain name it's saved
 * under. "Picture" on the unlock view makes one, and so does cover mode's "New drop picture" (M13).
 */
import { writePicture } from '../../../shared/picture.ts';
import type { CanonicalPassword } from '../core/password.ts';
import { pictureFileName } from '../core/picture.ts';

/** A drop picture made on this page, which the drop view it opens shows with its code. */
export interface NewPicture {
  readonly code: CanonicalPassword;
  readonly name: string;
  readonly blob: Blob;
}

export async function drawDropPicture(code: CanonicalPassword): Promise<NewPicture> {
  const png = await writePicture({ kind: 'drop', code });
  return { code, name: pictureFileName(new Date()), blob: new Blob([png], { type: 'image/png' }) };
}
