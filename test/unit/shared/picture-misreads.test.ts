/**
 * Nothing but our pictures reads as one (M12): photos, noise, mosaics in our look, grids of the
 * wrong kind, and our own pictures cropped or squeezed.
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import {
  PALETTES,
  type Palette,
  PICTURE_LAYOUTS,
  type PictureKind,
  pictureReadSize,
  READ_TILE_PX,
  readPicture,
  TILE_PX,
  tilesFromData,
} from '../../../shared/picture.ts';
import {
  addNoise,
  atReadSize,
  blank,
  crop,
  type Rgba,
  renderPicture as render,
  renderTiles,
  resize,
  randomSecret as secretFrom,
  seeded,
} from '../../helpers/pictures.ts';

const KINDS: readonly PictureKind[] = ['drop', 'key'];
const random = seeded(2028);
const randomSecret = (kind: PictureKind) => secretFrom(kind, random);

describe('nothing else reads as ours', () => {
  const W = 256;
  const shapes = [
    { kind: 'drop', height: 256 },
    { kind: 'key', height: 320 },
  ] as const;

  /** A photo-like image: a gradient, a few soft blobs of colour, and grain. */
  const photo = (width: number, height: number, r: () => number): Rgba => {
    const image = blank(width, height);
    const blobs = Array.from({ length: 2 + ((r() * 5) | 0) }, () => ({
      x: r() * width,
      y: r() * height,
      size: (0.1 + r() * 0.6) * width,
      colour: [r() * 255, r() * 255, r() * 255],
    }));
    const base = [r() * 255, r() * 255, r() * 255];
    const tilt = [160 * (r() - 0.5), 160 * (r() - 0.5)];
    const grain = 4 + r() * 30;
    // The blobs are smooth, so they are worked out once per 4 × 4 block: laying blob k over a
    // colour c gives c + w_k (colour_k − c), so all of them together give c · keep + add.
    const block = 4;
    const across = width / block;
    const keep = new Float64Array(across * (height / block));
    const add = new Float64Array(keep.length * 3);
    for (let at = 0; at < keep.length; at++) {
      const [cx, cy] = [((at % across) + 0.5) * block, (Math.floor(at / across) + 0.5) * block];
      let k = 1;
      const sum = [0, 0, 0];
      for (const blob of blobs) {
        const w = Math.exp(-((cx - blob.x) ** 2 + (cy - blob.y) ** 2) / (blob.size * blob.size));
        k *= 1 - w;
        for (let c = 0; c < 3; c++) sum[c] = (sum[c] ?? 0) * (1 - w) + w * (blob.colour[c] ?? 0);
      }
      keep[at] = k;
      add.set(sum, at * 3);
    }
    const [r0 = 0, g0 = 0, b0 = 0] = base;
    const [tiltX = 0, tiltY = 0] = tilt;
    const { data } = image;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const shade = (tiltX * x) / width + (tiltY * y) / height;
        const at = Math.floor(y / block) * across + Math.floor(x / block);
        const k = keep[at] ?? 1;
        const grainHere = grain * (r() - 0.5);
        const o = (y * width + x) * 4;
        data[o] = (r0 + shade) * k + (add[at * 3] ?? 0) + grainHere;
        data[o + 1] = (g0 + shade) * k + (add[at * 3 + 1] ?? 0) + grainHere;
        data[o + 2] = (b0 + shade) * k + (add[at * 3 + 2] ?? 0) + grainHere;
      }
    }
    return image;
  };

  /**
   * Random tiles of four levels, `tilePx` pixels each: our look, but none of our codewords. Our grid
   * at our read size, a finer grid, or one that doesn't line up with ours.
   */
  const mosaic = (cols: number, rows: number, tilePx: number, r: () => number): Rgba => {
    const tiles = Uint8Array.from({ length: cols * rows }, () => (r() * 4) | 0);
    return renderTiles(tiles, cols, PALETTES.drop[(r() * 8) | 0] as Palette, tilePx);
  };

  const noise = (width: number, height: number, r: () => number): Rgba => {
    const image = blank(width, height);
    const { data } = image;
    for (let o = 0; o < data.length; o += 4) {
      const bits = (r() * 2 ** 24) | 0; // one draw for the three channels
      data[o] = bits >>> 16;
      data[o + 1] = (bits >>> 8) & 255;
      data[o + 2] = bits & 255;
    }
    return image;
  };

  for (const { kind, height } of shapes) {
    const { cols, rows } = PICTURE_LAYOUTS[kind];
    test(`1,000 photos, noise images and mosaics shaped like a ${kind} picture`, () => {
      const r = seeded(kind === 'drop' ? 7 : 8);
      const makers = [
        () => photo(W, height, r),
        () => photo(W, height, r),
        () => noise(W, height, r),
        () => mosaic(cols, rows, READ_TILE_PX, r), // exactly our grid
        () => mosaic(cols * 2, rows * 2, READ_TILE_PX / 2, r),
        () => mosaic(cols * 0.75, rows * 0.75, (READ_TILE_PX * 4) / 3, r), // 12 tiles across
      ];
      let read = 0;
      for (let i = 0; i < 1000; i++) {
        const image = (makers[i % makers.length] as () => Rgba)();
        assert.equal(image.width * (rows / cols), height);
        if (readPicture(image) !== null) read++;
      }
      assert.equal(read, 0);
    });
  }

  test('a flat or nearly flat image', () => {
    for (const grey of [0, 128, 255]) {
      const image = blank(W, W);
      image.data.fill(grey);
      for (let i = 3; i < image.data.length; i += 4) image.data[i] = 255;
      assert.equal(readPicture(image), null);
      assert.equal(readPicture(addNoise(image, 3, grey)), null);
    }
  });

  test('a picture of ours faded until its levels are as close as noise', () => {
    // Levels this close are what a dim, flat photo has; the reader wants them clearly apart.
    const greys = (gap: number): Palette => {
      const level = (i: number): [number, number, number] => [
        100 + i * gap,
        100 + i * gap,
        100 + i * gap,
      ];
      return [level(0), level(1), level(2), level(3)];
    };
    for (const kind of KINDS) {
      const secret = randomSecret(kind);
      assert.equal(readPicture(render(secret, greys(8), READ_TILE_PX)), null, `${kind}: 8 apart`);
      assert.deepEqual(readPicture(render(secret, greys(30), READ_TILE_PX)), secret, kind);
    }
  });

  test('a grid whose kind doesn’t match it, or that the reader doesn’t know', () => {
    const palette = PALETTES.drop[0] as Palette;
    const drop = new Uint8Array(13);
    drop.set([0x2a, 0xbc]); // kind 2 (a key's) in the square grid
    const key = new Uint8Array(33);
    key.set([0x1a, 0xbc]); // kind 1 (a drop's) in the tall grid
    const unknown = new Uint8Array(13);
    unknown.set([0x3a, 0xbc]); // kind 3: some later version
    const zero = new Uint8Array(13); // kind 0
    for (const [name, grid, data] of [
      ['kind 2, square', 'drop', drop],
      ['kind 1, tall', 'key', key],
      ['kind 3', 'drop', unknown],
      ['kind 0', 'drop', zero],
    ] as const) {
      const image = renderTiles(tilesFromData(grid, data), PICTURE_LAYOUTS[grid].cols, palette, 16);
      assert.equal(readPicture(image), null, name);
    }
    // A control: the same path with the right kind reads.
    const control = new Uint8Array(13);
    control.set([0x10]);
    const image = renderTiles(tilesFromData('drop', control), 16, palette, 16);
    assert.deepEqual(readPicture(image), { kind: 'drop', code: '0000-0000-0000-0000-0000' });
  });

  test('a key picture whose bits after the key aren’t zero', () => {
    const data = new Uint8Array(33);
    data[0] = 0x20;
    data[32] = 0x01; // the last of the four bits after the key
    const image = renderTiles(tilesFromData('key', data), 16, PALETTES.key[0] as Palette, 16);
    assert.equal(readPicture(image), null);
    data[32] = 0;
    assert.equal(
      readPicture(renderTiles(tilesFromData('key', data), 16, PALETTES.key[0] as Palette, 16))
        ?.kind,
      'key',
    );
  });

  test('pictures of ours cropped or squeezed into the other shape', () => {
    for (const kind of KINDS) {
      const secret = randomSecret(kind);
      const full = render(secret, PALETTES[kind][0] as Palette, TILE_PX);
      const { width, height } = full;
      const cases: Record<string, Rgba> = {
        'cropped by a tile on one side': crop(full, 0, 0, TILE_PX, 0),
        'cropped by 32 px all round': crop(full, 32, 32, 32, 32),
        'cropped to keep its shape': crop(full, 64, (64 * height) / width, 0, 0),
        'squeezed into the other shape': resize(full, width, kind === 'drop' ? 1280 : 1024),
      };
      for (const [what, image] of Object.entries(cases)) {
        const size = pictureReadSize(image.width, image.height);
        const read = size ? readPicture(resize(image, size.width, size.height)) : null;
        assert.equal(read, null, `${kind}: ${what}`);
      }
      // A slight trim keeps every tile's centre inside its tile: it reads right, or not at all.
      const trimmed = crop(full, 8, 8, 8, 8);
      const read = readPicture(atReadSize(trimmed));
      assert.ok(read === null || isDeepStrictEqual(read, secret), `${kind}: trimmed by 8 px`);
    }
  });
});
