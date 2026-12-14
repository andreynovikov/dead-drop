/**
 * For the picture tests (M12): a PNG reader built on Node's zlib, independent of shared/png.ts, and
 * the kinds of damage a picture meets in messengers and galleries, simulated on pixel arrays.
 */
import { inflateSync } from 'node:zlib';
import {
  type Palette,
  PICTURE_LAYOUTS,
  type PictureKind,
  type PictureSecret,
  pictureReadSize,
  pictureTiles,
} from '../../shared/picture.ts';
import { crc32, type Rgb } from '../../shared/png.ts';

export interface Rgba {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8ClampedArray<ArrayBuffer>;
}

export interface DecodedPng extends Rgba {
  /** Chunk types in file order. */
  readonly chunks: readonly string[];
  readonly bitDepth: number;
  readonly colourType: number;
  /** For a palette image: the palette, and each pixel's index. */
  readonly palette?: readonly Rgb[];
  readonly indices?: Uint8Array;
}

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Reads a non-interlaced PNG (grey, RGB, palette, grey + alpha or RGBA; 8 bits, or fewer for
 * grey and palette). Throws on a bad signature, a bad CRC or anything it doesn't support. */
export function readPng(file: Uint8Array): DecodedPng {
  const buf = Buffer.from(file.buffer, file.byteOffset, file.byteLength);
  if (!buf.subarray(0, 8).equals(SIGNATURE)) throw new Error('not a PNG signature');
  const chunks: string[] = [];
  const idat: Buffer[] = [];
  let header: Buffer | undefined;
  let plte: Buffer | undefined;
  for (let at = 8; at < buf.length; ) {
    const length = buf.readUInt32BE(at);
    const type = buf.toString('latin1', at + 4, at + 8);
    const data = buf.subarray(at + 8, at + 8 + length);
    if (buf.readUInt32BE(at + 8 + length) !== crc32(buf.subarray(at + 4, at + 8 + length))) {
      throw new Error(`bad CRC in ${type}`);
    }
    chunks.push(type);
    if (type === 'IHDR') header = data;
    else if (type === 'PLTE') plte = data;
    else if (type === 'IDAT') idat.push(data);
    at += 12 + length;
    if (type === 'IEND') {
      if (at !== buf.length) throw new Error('bytes after IEND');
      break;
    }
  }
  if (!header) throw new Error('no IHDR');
  const width = header.readUInt32BE(0);
  const height = header.readUInt32BE(4);
  const [bitDepth = 0, colourType = 0, , , interlace] = header.subarray(8);
  if (interlace !== 0) throw new Error('interlaced PNGs are not supported');
  const channels = ({ 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 } as Record<number, number>)[colourType];
  if (channels === undefined) throw new Error(`colour type ${colourType}`);
  if (bitDepth !== 8 && !(bitDepth < 8 && (colourType === 0 || colourType === 3))) {
    throw new Error(`bit depth ${bitDepth} with colour type ${colourType}`);
  }
  const raw = inflateSync(Buffer.concat(idat));
  const rowBytes = Math.ceil((width * channels * bitDepth) / 8);
  const bpp = Math.max(1, (channels * bitDepth) / 8);
  if (raw.length !== height * (rowBytes + 1)) throw new Error('IDAT has the wrong length');

  const rows = new Uint8Array(height * rowBytes);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (rowBytes + 1)];
    const line = raw.subarray(y * (rowBytes + 1) + 1, (y + 1) * (rowBytes + 1));
    for (let x = 0; x < rowBytes; x++) {
      const a = x >= bpp ? (rows[y * rowBytes + x - bpp] ?? 0) : 0;
      const b = y > 0 ? (rows[(y - 1) * rowBytes + x] ?? 0) : 0;
      const c = x >= bpp && y > 0 ? (rows[(y - 1) * rowBytes + x - bpp] ?? 0) : 0;
      const p = a + b - c;
      const [pa, pb, pc] = [Math.abs(p - a), Math.abs(p - b), Math.abs(p - c)];
      const predictor = [0, a, b, (a + b) >> 1, pa <= pb && pa <= pc ? a : pb <= pc ? b : c][
        filter ?? -1
      ];
      if (predictor === undefined) throw new Error(`filter type ${filter}`);
      rows[y * rowBytes + x] = ((line[x] ?? 0) + predictor) & 0xff;
    }
  }

  const sample = (y: number, i: number): number => {
    if (bitDepth === 8) return rows[y * rowBytes + i] ?? 0;
    const perByte = 8 / bitDepth;
    const byte = rows[y * rowBytes + Math.floor(i / perByte)] ?? 0;
    return (byte >> (8 - bitDepth * ((i % perByte) + 1))) & ((1 << bitDepth) - 1);
  };
  const palette: Rgb[] | undefined = plte
    ? Array.from({ length: plte.length / 3 }, (_, i) => [
        plte[i * 3] ?? 0,
        plte[i * 3 + 1] ?? 0,
        plte[i * 3 + 2] ?? 0,
      ])
    : undefined;
  const data = new Uint8ClampedArray(width * height * 4);
  const indices = colourType === 3 ? new Uint8Array(width * height) : undefined;
  const scale = colourType === 0 ? 255 / ((1 << bitDepth) - 1) : 1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      const s = (k: number) => sample(y, x * channels + k);
      if (colourType === 3) {
        const colour = palette?.[s(0)];
        if (!colour) throw new Error('index outside the palette');
        if (indices) indices[y * width + x] = s(0);
        data.set([...colour, 255], o);
      } else if (colourType === 0 || colourType === 4) {
        const g = s(0) * scale;
        data.set([g, g, g, colourType === 4 ? s(1) : 255], o);
      } else {
        data.set([s(0), s(1), s(2), colourType === 6 ? s(3) : 255], o);
      }
    }
  }
  return {
    width,
    height,
    data,
    chunks,
    bitDepth,
    colourType,
    ...(palette && { palette }),
    ...(indices && { indices }),
  };
}

/** Deterministic pseudo-random numbers in [0, 1), so a failure can be reproduced. */
export function seeded(seed: number): () => number {
  let x = seed >>> 0 || 1;
  return () => {
    x = (x ^ (x << 13)) >>> 0;
    x = (x ^ (x >>> 17)) >>> 0;
    x = (x ^ (x << 5)) >>> 0;
    return x / 2 ** 32;
  };
}

/** Normally distributed, mean 0, standard deviation 1 (Box–Muller, two at a time). */
export function gaussian(random: () => number): () => number {
  let spare: number | undefined;
  return () => {
    if (spare !== undefined) {
      const out = spare;
      spare = undefined;
      return out;
    }
    const radius = Math.sqrt(-2 * Math.log(random() || 1e-12));
    const angle = 2 * Math.PI * random();
    spare = radius * Math.sin(angle);
    return radius * Math.cos(angle);
  };
}

export function blank(width: number, height: number): Rgba {
  return { width, height, data: new Uint8ClampedArray(width * height * 4).fill(255) };
}

/** Tiles of `tilePx` pixels in the palette's colours (as shared/picture.ts writes them). */
export function renderTiles(
  tiles: Uint8Array,
  cols: number,
  palette: readonly Rgb[],
  tilePx: number,
): Rgba {
  const rows = tiles.length / cols;
  const image = blank(cols * tilePx, rows * tilePx);
  const { data, width } = image;
  for (let y = 0; y < image.height; y++) {
    for (let col = 0; col < cols; col++) {
      const [r, g, b] = palette[tiles[Math.floor(y / tilePx) * cols + col] ?? 0] ?? [0, 0, 0];
      // The pixels whose Math.floor(x / tilePx) is col: tilePx needn't be a whole number.
      for (
        let x = Math.ceil(col * tilePx);
        x < Math.min(width, Math.ceil((col + 1) * tilePx));
        x++
      ) {
        const o = (y * width + x) * 4;
        data[o] = r;
        data[o + 1] = g;
        data[o + 2] = b;
      }
    }
  }
  return image;
}

/**
 * For each of `to` new pixels along one axis, the old pixels it is made of and their weights:
 * by area when shrinking (each new pixel the mean of the old ones it covers, in part where it
 * covers part of one, as careful scalers do), linear between the two nearest when enlarging.
 */
function taps(from: number, to: number): { index: Int32Array; weight: Float64Array }[] {
  const scale = from / to;
  const out: { index: Int32Array; weight: Float64Array }[] = [];
  for (let o = 0; o < to; o++) {
    const index: number[] = [];
    const weight: number[] = [];
    if (scale > 1) {
      const [a, b] = [o * scale, (o + 1) * scale];
      for (let i = Math.floor(a); i < Math.ceil(b); i++) {
        const w = Math.min(b, i + 1) - Math.max(a, i);
        if (w > 0) {
          index.push(Math.min(i, from - 1));
          weight.push(w / scale);
        }
      }
    } else {
      const f = Math.max(0, Math.min(from - 1, (o + 0.5) * scale - 0.5));
      const i0 = Math.floor(f);
      index.push(i0, Math.min(i0 + 1, from - 1));
      weight.push(1 - (f - i0), f - i0);
    }
    out.push({ index: Int32Array.from(index), weight: Float64Array.from(weight) });
  }
  return out;
}

/** Resamples to `width` × `height`, one axis at a time (see `taps`). */
export function resize(image: Rgba, width: number, height: number): Rgba {
  const across = taps(image.width, width);
  const down = taps(image.height, height);
  // Across first: every old row becomes `width` pixels wide.
  const wide = new Float64Array(width * image.height * 4);
  for (let y = 0; y < image.height; y++) {
    for (let x = 0; x < width; x++) {
      const { index, weight } = across[x] as { index: Int32Array; weight: Float64Array };
      for (let c = 0; c < 4; c++) {
        let v = 0;
        for (let k = 0; k < index.length; k++) {
          v += (weight[k] ?? 0) * (image.data[(y * image.width + (index[k] ?? 0)) * 4 + c] ?? 0);
        }
        wide[(y * width + x) * 4 + c] = v;
      }
    }
  }
  const out = blank(width, height);
  for (let y = 0; y < height; y++) {
    const { index, weight } = down[y] as { index: Int32Array; weight: Float64Array };
    for (let x = 0; x < width; x++) {
      for (let c = 0; c < 4; c++) {
        let v = 0;
        for (let k = 0; k < index.length; k++) {
          v += (weight[k] ?? 0) * (wide[((index[k] ?? 0) * width + x) * 4 + c] ?? 0);
        }
        out.data[(y * width + x) * 4 + c] = v;
      }
    }
  }
  return out;
}

/** Adds Gaussian noise of standard deviation `sigma` to every channel of every pixel. */
export function addNoise(image: Rgba, sigma: number, seed: number): Rgba {
  const normal = gaussian(seeded(seed));
  const data = image.data.slice();
  for (let i = 0; i < data.length; i++) {
    if (i % 4 !== 3) data[i] = (data[i] ?? 0) + sigma * normal();
  }
  return { ...image, data };
}

/** Rounds every channel to a multiple of `step` (fewer levels, as cheap encoders keep). */
export function quantise(image: Rgba, step: number): Rgba {
  const data = image.data.map((v, i) => (i % 4 === 3 ? v : Math.round(v / step) * step));
  return { ...image, data };
}

/** Ways of turning colour into grey, as photo apps and libraries do it. */
export const GREY_FORMULAS: Readonly<Record<string, (r: number, g: number, b: number) => number>> =
  {
    rec601: (r, g, b) => 0.299 * r + 0.587 * g + 0.114 * b,
    rec709: (r, g, b) => 0.2126 * r + 0.7152 * g + 0.0722 * b,
    average: (r, g, b) => (r + g + b) / 3,
    lightness: (r, g, b) => (Math.max(r, g, b) + Math.min(r, g, b)) / 2,
    cieL: (r, g, b) => {
      const linear = (c: number) => {
        const v = c / 255;
        return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
      };
      const y = 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
      const f = y > 216 / 24389 ? Math.cbrt(y) : ((24389 / 27) * y + 16) / 116;
      return (116 * f - 16) * 2.55;
    },
  };

export function toGrey(image: Rgba, formula: (r: number, g: number, b: number) => number): Rgba {
  const data = image.data.slice();
  for (let i = 0; i < data.length; i += 4) {
    const g = formula(data[i] ?? 0, data[i + 1] ?? 0, data[i + 2] ?? 0);
    data[i] = g;
    data[i + 1] = g;
    data[i + 2] = g;
  }
  return { ...image, data };
}

/** Cuts `left`, `top`, `right` and `bottom` pixels off the edges. */
export function crop(image: Rgba, left: number, top: number, right: number, bottom: number): Rgba {
  const width = image.width - left - right;
  const height = image.height - top - bottom;
  const out = blank(width, height);
  for (let y = 0; y < height; y++) {
    const from = ((y + top) * image.width + left) * 4;
    out.data.set(image.data.subarray(from, from + width * 4), y * width * 4);
  }
  return out;
}

const CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/** A well-formed code or key, drawn from `random`. */
export function randomSecret(kind: PictureKind, random: () => number): PictureSecret {
  if (kind === 'drop') {
    const symbols = Array.from({ length: 20 }, () => CODE_ALPHABET[(random() * 32) | 0]).join('');
    return { kind, code: symbols.match(/.{4}/g)?.join('-') ?? '' };
  }
  const bytes = Uint8Array.from({ length: 32 }, () => (random() * 256) | 0);
  return { kind, key: `ddk_${Buffer.from(bytes).toString('base64url')}` };
}

/** A picture's tiles drawn straight to pixels, `tilePx` a tile. */
export function renderPicture(secret: PictureSecret, palette: Palette, tilePx: number): Rgba {
  return renderTiles(pictureTiles(secret), PICTURE_LAYOUTS[secret.kind].cols, palette, tilePx);
}

/** An image scaled as the page reads it, READ_TILE_PX a tile. Throws if its shape has no grid. */
export function atReadSize(image: Rgba): Rgba {
  const size = pictureReadSize(image.width, image.height);
  if (!size) throw new Error(`${image.width}×${image.height} has no grid`);
  return resize(image, size.width, size.height);
}
