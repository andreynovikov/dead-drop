/**
 * Pictures that carry a drop's code or an upload key (M12, decision 28): a grid of large square
 * tiles in four colours of clearly different lightness, so each tile holds 2 bits, with
 * Reed–Solomon parity over the whole grid. They survive what messengers and phone galleries do to
 * photos (recompression as JPEG or WebP, scaling, conversion to grey), but not cropping.
 *
 *  - A drop picture is 16 × 16 tiles (1024 × 1024 px): 64 bytes, of which 13 are data (a 4-bit
 *    kind and the code's 20 five-bit symbols) and 51 parity, which correct any 25 damaged bytes.
 *  - A key picture is 16 × 20 tiles (1024 × 1280 px): 80 bytes, of which 33 are data (the kind,
 *    the key's 32 bytes and 4 zero bits) and 47 parity, which correct any 23.
 *
 * The reader picks the grid from the aspect ratio, averages the lightness of each tile's centre,
 * sorts the averages into four levels (darkest = 0), and decodes. It goes by lightness order, not
 * by colour, so it needs no list of palettes and reads a grey copy too. A picture that doesn't
 * decode, or whose kind doesn't match its grid, isn't one of ours.
 *
 * Writing and reading are pure: the page draws a picture onto a canvas and hands the pixels in;
 * the PNG is written byte by byte (shared/png.ts), never exported from a canvas.
 */
import {
  CODE_ALPHABET,
  CODE_GROUP_LENGTH,
  CODE_LENGTH,
  UPLOAD_KEY_BYTES,
  UPLOAD_KEY_PATTERN,
  UPLOAD_KEY_PREFIX,
} from './contract.ts';
import { type Bytes, base64urlDecode, base64urlEncode } from './encoding.ts';
import { type Rgb, writePalettePng } from './png.ts';
import { rsDecode, rsEncode } from './reed-solomon.ts';

/** What a picture carries: a generated code in its canonical form, or an upload key. */
export type PictureSecret =
  | { readonly kind: 'drop'; readonly code: string }
  | { readonly kind: 'key'; readonly key: string };

export type PictureKind = PictureSecret['kind'];

// ─── Picture format (frozen: changing anything below strands every picture made) ──────────────

interface Layout {
  readonly cols: number;
  readonly rows: number;
  readonly dataBytes: number;
  readonly parityBytes: number;
  /** The first 4 bits of the data. A kind the reader doesn't know means a picture not ours. */
  readonly kind: number;
}

export const PICTURE_LAYOUTS: Readonly<Record<PictureKind, Layout>> = {
  drop: { cols: 16, rows: 16, dataBytes: 13, parityBytes: 51, kind: 0x1 },
  key: { cols: 16, rows: 20, dataBytes: 33, parityBytes: 47, kind: 0x2 },
};

/** A tile's side in a written picture. */
export const TILE_PX = 64;
/** Levels a tile can take: 2 bits. */
const LEVELS = 4;

/**
 * XORed over the codeword before it becomes tiles, so a picture of one colour (whose levels the
 * reader can only guess) isn't the all-zero codeword, and the levels come out evenly mixed.
 * Bytes from xorshift32 with a fixed seed.
 */
const MASK: Uint8Array = (() => {
  const out = new Uint8Array(80);
  let x = 0x2545f491;
  for (let i = 0; i < out.length; i++) {
    x = (x ^ (x << 13)) >>> 0;
    x = (x ^ (x >>> 17)) >>> 0;
    x = (x ^ (x << 5)) >>> 0;
    out[i] = x >>> 24;
  }
  return out;
})();

// ─── Not part of the format ──────────────────────────────────────────────────

/** A picture's four colours, darkest first: one for each level. */
export type Palette = readonly [Rgb, Rgb, Rgb, Rgb];

/**
 * The colours of a picture, picked at random for each one, so pictures don't all look alike. The
 * kinds draw from families of their own, so people can tell them apart: a drop picture is square
 * and coloured, a key picture taller and grey. Each palette keeps its order with clear gaps under
 * every common way of turning colour into grey (test/unit/shared/picture.test.ts). The reader goes
 * by lightness alone and knows none of them, so the lists can change freely.
 */
export const PALETTES: Readonly<Record<PictureKind, readonly Palette[]>> = {
  drop: [
    // ocean, forest, ember, plum, indigo, dusk, moss, sea
    [
      [0x11, 0x2d, 0x4e],
      [0x2c, 0x7a, 0x9a],
      [0x6b, 0xbc, 0xc0],
      [0xc7, 0xee, 0xea],
    ],
    [
      [0x18, 0x33, 0x1e],
      [0x4a, 0x7a, 0x4b],
      [0x94, 0xb6, 0x72],
      [0xe6, 0xe8, 0xba],
    ],
    [
      [0x43, 0x1e, 0x15],
      [0xaa, 0x4f, 0x2d],
      [0xdc, 0x97, 0x50],
      [0xf2, 0xe1, 0xbd],
    ],
    [
      [0x3c, 0x1a, 0x39],
      [0x91, 0x4c, 0x7b],
      [0xcb, 0x8f, 0xab],
      [0xf4, 0xda, 0xdd],
    ],
    [
      [0x1f, 0x24, 0x56],
      [0x4f, 0x63, 0xae],
      [0x81, 0xab, 0xe0],
      [0xce, 0xe7, 0xfc],
    ],
    [
      [0x29, 0x20, 0x4d],
      [0x7f, 0x52, 0x8a],
      [0xdd, 0x8e, 0x80],
      [0xfc, 0xde, 0xae],
    ],
    [
      [0x2e, 0x29, 0x11],
      [0x63, 0x70, 0x39],
      [0xb8, 0xa6, 0x63],
      [0xef, 0xe2, 0xbe],
    ],
    [
      [0x0b, 0x33, 0x3a],
      [0x1c, 0x89, 0x73],
      [0x77, 0xbd, 0x98],
      [0xe0, 0xe8, 0xca],
    ],
  ],
  key: [
    // graphite, warm grey, cool grey, stone
    [
      [0x27, 0x27, 0x27],
      [0x66, 0x66, 0x66],
      [0xa3, 0xa3, 0xa3],
      [0xe2, 0xe2, 0xe2],
    ],
    [
      [0x2d, 0x27, 0x22],
      [0x6c, 0x64, 0x5d],
      [0xa9, 0xa4, 0x9a],
      [0xe6, 0xe2, 0xd9],
    ],
    [
      [0x23, 0x29, 0x30],
      [0x5f, 0x68, 0x6f],
      [0x9d, 0xa6, 0xab],
      [0xdc, 0xe5, 0xe7],
    ],
    [
      [0x28, 0x29, 0x24],
      [0x67, 0x67, 0x5f],
      [0xa6, 0xa4, 0x9c],
      [0xe4, 0xe2, 0xdb],
    ],
  ],
};

/** The largest picture file the page reads. */
export const MAX_PICTURE_BYTES = 32 * 1024 * 1024;
/** A tile's side on the canvas the page reads a picture from (`pictureReadSize`). */
export const READ_TILE_PX = 16;
/** A smaller picture has too few pixels per tile to read. */
const MIN_TILE_PX = 4;
/** How far a picture's aspect ratio may be from its grid's (rounding when scaled). */
const ASPECT_TOLERANCE = 0.02;
/** Adjacent levels' mean lightness must differ by this much (of 255), or the picture is flat. */
const MIN_LEVEL_GAP = 20;

// ─── Writing ─────────────────────────────────────────────────────────────────

/** Packs fields of `width` bits, most significant bit first, into `length` bytes. */
function packBits(fields: readonly (readonly [number, number])[], length: number): Bytes {
  const out = new Uint8Array(length);
  let bit = 0;
  for (const [value, width] of fields) {
    for (let i = width - 1; i >= 0; i--, bit++) {
      if ((value >>> i) & 1) out[bit >> 3] = (out[bit >> 3] ?? 0) | (0x80 >> (bit & 7));
    }
  }
  if (bit > length * 8) throw new RangeError('fields longer than the data');
  return out;
}

/** `width` bits from bit `offset`, most significant first. */
function readBits(bytes: Uint8Array, offset: number, width: number): number {
  let value = 0;
  for (let bit = offset; bit < offset + width; bit++) {
    value = (value << 1) | (((bytes[bit >> 3] ?? 0) >> (7 - (bit & 7))) & 1);
  }
  return value;
}

const CANONICAL_CODE = new RegExp(
  `^[${CODE_ALPHABET}]{${CODE_GROUP_LENGTH}}(-[${CODE_ALPHABET}]{${CODE_GROUP_LENGTH}}){${
    CODE_LENGTH / CODE_GROUP_LENGTH - 1
  }}$`,
);

/** The data bytes of a picture: its kind, then the secret. */
function dataOf(secret: PictureSecret): Bytes {
  const layout = PICTURE_LAYOUTS[secret.kind];
  if (secret.kind === 'drop') {
    if (!CANONICAL_CODE.test(secret.code)) throw new RangeError('not a code in canonical form');
    const symbols = [...secret.code.replaceAll('-', '')].map((ch) => CODE_ALPHABET.indexOf(ch));
    return packBits([[layout.kind, 4], ...symbols.map((s) => [s, 5] as const)], layout.dataBytes);
  }
  let bytes: Uint8Array | undefined;
  try {
    if (UPLOAD_KEY_PATTERN.test(secret.key)) {
      bytes = base64urlDecode(secret.key.slice(UPLOAD_KEY_PREFIX.length));
    }
  } catch {
    // not canonical base64url: the last character carries bits past the key
  }
  if (bytes?.length !== UPLOAD_KEY_BYTES) throw new RangeError('not an upload key');
  return packBits([[layout.kind, 4], ...[...bytes].map((b) => [b, 8] as const)], layout.dataBytes);
}

/** The level (0 darkest … 3 lightest) of each tile, row by row. */
export function pictureTiles(secret: PictureSecret): Uint8Array {
  return tilesFromData(secret.kind, dataOf(secret));
}

/**
 * The tiles of a grid holding `data` as it is, whatever kind it names: for tests, which need
 * pictures that aren't ours in every other respect.
 */
export function tilesFromData(grid: PictureKind, data: Uint8Array): Uint8Array {
  const layout = PICTURE_LAYOUTS[grid];
  if (data.length !== layout.dataBytes) throw new RangeError('wrong data length for the grid');
  const word = rsEncode(data, layout.parityBytes);
  const tiles = new Uint8Array(layout.cols * layout.rows);
  for (let t = 0; t < tiles.length; t++) {
    const byte = (word[t >> 2] ?? 0) ^ (MASK[t >> 2] ?? 0);
    tiles[t] = (byte >> (6 - 2 * (t & 3))) & 3;
  }
  return tiles;
}

export interface WritePictureOptions {
  /** Picks the palette; `crypto.getRandomValues` unless a test says otherwise. */
  readonly random?: (length: number) => Uint8Array;
  /** A palette of the caller's, darkest first, instead of a random one of the kind's. */
  readonly palette?: Palette;
}

/** The picture as a PNG file: `TILE_PX` pixels a tile, four colours, no metadata. */
export function writePicture(
  secret: PictureSecret,
  options: WritePictureOptions = {},
): Promise<Bytes> {
  const layout = PICTURE_LAYOUTS[secret.kind];
  const tiles = pictureTiles(secret);
  const random = options.random ?? ((n: number) => crypto.getRandomValues(new Uint8Array(n)));
  // Each family's count divides 256, so the pick is unbiased.
  const family = PALETTES[secret.kind];
  const palette = options.palette ?? family[(random(1)[0] ?? 0) % family.length];
  if (!palette) throw new RangeError('no palette');
  return writePalettePng(
    layout.cols * TILE_PX,
    layout.rows * TILE_PX,
    palette,
    (x, y) => tiles[Math.floor(y / TILE_PX) * layout.cols + Math.floor(x / TILE_PX)] ?? 0,
  );
}

// ─── Reading ─────────────────────────────────────────────────────────────────

/** Pixels as a canvas gives them: RGBA, 4 bytes a pixel, row by row (`ImageData` is one). */
export interface PixelImage {
  readonly width: number;
  readonly height: number;
  readonly data: ArrayLike<number>;
}

/** The grid whose aspect ratio `width` × `height` has, if it is large enough to read. */
function layoutFor(width: number, height: number): Layout | null {
  if (!(width > 0 && height > 0)) return null;
  for (const layout of Object.values(PICTURE_LAYOUTS)) {
    const ratio = layout.cols / layout.rows;
    if (width < layout.cols * MIN_TILE_PX || height < layout.rows * MIN_TILE_PX) continue;
    if (Math.abs(width / height - ratio) <= ASPECT_TOLERANCE * ratio) return layout;
  }
  return null;
}

/**
 * The size to draw an image of `width` × `height` at before reading it (`READ_TILE_PX` a tile), or
 * null when no grid has its shape, so it can't be one of ours.
 */
export function pictureReadSize(
  width: number,
  height: number,
): { readonly width: number; readonly height: number } | null {
  const layout = layoutFor(width, height);
  return layout && { width: layout.cols * READ_TILE_PX, height: layout.rows * READ_TILE_PX };
}

/** Rec. 601 luma of each tile's centre (its middle half in each direction), row by row. */
function tileLightness(image: PixelImage, layout: Layout): number[] {
  const { width, data } = image;
  const tileW = width / layout.cols;
  const tileH = image.height / layout.rows;
  const out: number[] = [];
  for (let row = 0; row < layout.rows; row++) {
    const y0 = Math.round((row + 0.25) * tileH);
    const y1 = Math.round((row + 0.75) * tileH);
    for (let col = 0; col < layout.cols; col++) {
      const x0 = Math.round((col + 0.25) * tileW);
      const x1 = Math.round((col + 0.75) * tileW);
      let sum = 0;
      for (let y = y0; y < y1; y++) {
        for (let x = x0; x < x1; x++) {
          const i = (y * width + x) * 4;
          sum += 299 * (data[i] ?? 0) + 587 * (data[i + 1] ?? 0) + 114 * (data[i + 2] ?? 0);
        }
      }
      out.push(sum / 1000 / ((y1 - y0) * (x1 - x0)));
    }
  }
  return out;
}

/**
 * Sorts lightness values into four levels: the split of the sorted values into four runs with the
 * least squared distance to their means (optimal 1-D k-means, by dynamic programming). Null when
 * two neighbouring levels are too close to be told apart: a flat or low-contrast image.
 */
function classify(values: readonly number[]): Uint8Array | null {
  const sorted = [...values].sort((a, b) => a - b);
  const n = sorted.length;
  const sum = new Float64Array(n + 1);
  const squares = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) {
    const v = sorted[i] ?? 0;
    sum[i + 1] = (sum[i] ?? 0) + v;
    squares[i + 1] = (squares[i] ?? 0) + v * v;
  }
  /** Squared distance of sorted[i..j) to its mean. */
  const cost = (i: number, j: number): number => {
    const s = (sum[j] ?? 0) - (sum[i] ?? 0);
    return (squares[j] ?? 0) - (squares[i] ?? 0) - (s * s) / (j - i);
  };
  // best[k][j]: the least cost of sorted[0..j) in k + 1 runs; start[k][j]: where its last run starts.
  const best = Array.from({ length: LEVELS }, () => new Float64Array(n + 1).fill(Infinity));
  const start = Array.from({ length: LEVELS }, () => new Int32Array(n + 1));
  for (let j = 1; j <= n; j++) (best[0] as Float64Array)[j] = cost(0, j);
  for (let k = 1; k < LEVELS; k++) {
    const prev = best[k - 1] as Float64Array;
    const here = best[k] as Float64Array;
    const starts = start[k] as Int32Array;
    for (let j = k + 1; j <= n; j++) {
      let least = Infinity;
      let from = k;
      for (let i = k; i < j; i++) {
        const c = (prev[i] ?? Infinity) + cost(i, j);
        if (c < least) {
          least = c;
          from = i;
        }
      }
      here[j] = least;
      starts[j] = from;
    }
  }
  const bounds = [n];
  for (let k = LEVELS - 1; k > 0; k--) {
    bounds.unshift((start[k] as Int32Array)[bounds[0] ?? n] ?? 0);
  }
  bounds.unshift(0);
  const means = bounds
    .slice(1)
    .map((end, k) => ((sum[end] ?? 0) - (sum[bounds[k] ?? 0] ?? 0)) / (end - (bounds[k] ?? 0)));
  for (let k = 1; k < LEVELS; k++) {
    if ((means[k] ?? 0) - (means[k - 1] ?? 0) < MIN_LEVEL_GAP) return null;
  }
  // A value's level: how many of the thresholds between neighbouring runs lie below it.
  const thresholds = bounds
    .slice(1, LEVELS)
    .map((b) => ((sorted[b - 1] ?? 0) + (sorted[b] ?? 0)) / 2);
  return Uint8Array.from(values, (v) => thresholds.filter((t) => t < v).length);
}

/** The data a picture's tiles hold, corrected, or null when they don't decode. */
function dataFrom(levels: Uint8Array, layout: Layout): Uint8Array | null {
  const word = new Uint8Array(layout.dataBytes + layout.parityBytes);
  for (let t = 0; t < levels.length; t++) {
    word[t >> 2] = (word[t >> 2] ?? 0) | ((levels[t] ?? 0) << (6 - 2 * (t & 3)));
  }
  for (let i = 0; i < word.length; i++) word[i] = (word[i] ?? 0) ^ (MASK[i] ?? 0);
  return rsDecode(word, layout.parityBytes)?.subarray(0, layout.dataBytes) ?? null;
}

/** What a picture carries, with a key as its bytes (`readPictureBits`). */
export type PictureBits =
  | { readonly kind: 'drop'; readonly code: string }
  | { readonly kind: 'key'; readonly key: Bytes };

/**
 * The code or key a picture carries, or null when it isn't one of ours: wrong shape, too flat,
 * too damaged to decode, or a kind that doesn't match its grid.
 */
export function readPicture(image: PixelImage): PictureSecret | null {
  const bits = readPictureBits(image);
  if (bits?.kind !== 'key') return bits;
  return { kind: 'key', key: UPLOAD_KEY_PREFIX + base64urlEncode(bits.key) };
}

/**
 * As `readPicture`, with a key as its 32 bytes rather than as text. The cover page (M13) reads
 * pictures with this, so its script holds no key prefix (it puts its own together).
 */
export function readPictureBits(image: PixelImage): PictureBits | null {
  const layout = layoutFor(image.width, image.height);
  if (!layout) return null;
  if (image.data.length !== image.width * image.height * 4) {
    throw new RangeError('pixel data must be RGBA, 4 bytes a pixel');
  }
  const levels = classify(tileLightness(image, layout));
  if (!levels) return null;
  const data = dataFrom(levels, layout);
  if (!data || readBits(data, 0, 4) !== layout.kind) return null;

  if (layout === PICTURE_LAYOUTS.drop) {
    let symbols = '';
    for (let i = 0; i < CODE_LENGTH; i++) symbols += CODE_ALPHABET[readBits(data, 4 + i * 5, 5)];
    const groups = symbols.match(new RegExp(`.{${CODE_GROUP_LENGTH}}`, 'g')) ?? [];
    return { kind: 'drop', code: groups.join('-') };
  }
  const keyBits = UPLOAD_KEY_BYTES * 8;
  // The bits after the key are zero in every key picture.
  if (readBits(data, 4 + keyBits, layout.dataBytes * 8 - 4 - keyBits) !== 0) return null;
  const key = Uint8Array.from({ length: UPLOAD_KEY_BYTES }, (_, i) => readBits(data, 4 + i * 8, 8));
  return { kind: 'key', key };
}
