/**
 * A minimal PNG writer for palette images (M12): IHDR, PLTE, IDAT and IEND, nothing else. No
 * metadata (no text, time, gamma, colour profile or physical size), and no canvas: the pixels never
 * go through one, so browsers that add noise to canvas exports (fingerprinting protection) can't
 * touch them. Deflate comes from `CompressionStream`, which Node and the browsers both have.
 */
import type { Bytes } from './encoding.ts';

export type Rgb = readonly [number, number, number];

const SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
/** PNG colour type 3: each pixel is an index into PLTE. */
const COLOUR_TYPE_PALETTE = 3;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

/** CRC-32 (ISO 3309), as PNG chunks carry it. */
export function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (const byte of bytes) c = (CRC_TABLE[(c ^ byte) & 0xff] ?? 0) ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Bytes {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

/** zlib (RFC 1950), which is what IDAT holds. */
async function deflate(data: Bytes): Promise<Bytes> {
  const stream = new Blob([data]).stream().pipeThrough(new CompressionStream('deflate'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/**
 * A PNG of `width` × `height` pixels whose pixel (x, y) is `palette[indexAt(x, y)]`. The bit depth
 * is the smallest that holds every index (2 for four colours).
 */
export async function writePalettePng(
  width: number,
  height: number,
  palette: readonly Rgb[],
  indexAt: (x: number, y: number) => number,
): Promise<Bytes> {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
    throw new RangeError('the image needs a whole, positive size');
  }
  if (palette.length < 1 || palette.length > 256) throw new RangeError('1 to 256 colours');
  const depth = palette.length <= 2 ? 1 : palette.length <= 4 ? 2 : palette.length <= 16 ? 4 : 8;
  const perByte = 8 / depth;
  const rowBytes = Math.ceil(width / perByte);

  const header = new Uint8Array(13);
  const view = new DataView(header.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  header.set([depth, COLOUR_TYPE_PALETTE, 0, 0, 0], 8); // compression, filter, interlace: none

  const plte = new Uint8Array(palette.length * 3);
  palette.forEach((rgb, i) => {
    for (const [c, value] of rgb.entries()) {
      if (!Number.isInteger(value) || value < 0 || value > 255) throw new RangeError('bad colour');
      plte[i * 3 + c] = value;
    }
  });

  // Each row: filter type 0 (none), then the indices, the first pixel in the high bits.
  const raw = new Uint8Array(height * (1 + rowBytes));
  for (let y = 0; y < height; y++) {
    const row = y * (1 + rowBytes) + 1;
    for (let x = 0; x < width; x++) {
      const index = indexAt(x, y);
      if (!Number.isInteger(index) || index < 0 || index >= palette.length) {
        throw new RangeError('pixel index outside the palette');
      }
      const shift = 8 - depth * ((x % perByte) + 1);
      const at = row + Math.floor(x / perByte);
      raw[at] = (raw[at] ?? 0) | (index << shift);
    }
  }

  const parts = [
    Uint8Array.from(SIGNATURE),
    chunk('IHDR', header),
    chunk('PLTE', plte),
    chunk('IDAT', await deflate(raw)),
    chunk('IEND', new Uint8Array(0)),
  ];
  const out = new Uint8Array(parts.reduce((sum, p) => sum + p.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}
