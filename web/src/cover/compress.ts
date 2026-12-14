/**
 * What the cover page (M13) does with any picture: JPEG on a canvas at the chosen quality. Very
 * large photos are scaled to fit what every browser's canvas takes (iOS Safari refuses more than
 * about 16.7 megapixels), as online compressors do.
 */

/** JPEG quality for each choice. */
export const QUALITIES = { small: 0.6, balanced: 0.75, high: 0.9 } as const;
export type Quality = keyof typeof QUALITIES;

const MAX_PIXELS = 16_000_000;

export async function compressImage(bitmap: ImageBitmap, quality: Quality): Promise<Blob> {
  const scale = Math.min(1, Math.sqrt(MAX_PIXELS / (bitmap.width * bitmap.height)));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  try {
    const context = canvas.getContext('2d');
    if (!context) throw new Error('no canvas');
    // JPEG has no transparency: what was see-through turns white, not black.
    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.imageSmoothingQuality = 'high';
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, 'image/jpeg', QUALITIES[quality]),
    );
    if (!blob) throw new Error('not encoded');
    return blob;
  } finally {
    // Safari keeps a canvas's memory until it's resized.
    canvas.width = 0;
    canvas.height = 0;
  }
}

/** The result's name: `beach.png` → `beach-compressed.jpg`. */
export function compressedName(name: string): string {
  const base = name.replace(/\.[^.]*$/, '').trim();
  return `${base === '' ? 'image' : base}-compressed.jpg`;
}
