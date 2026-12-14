/**
 * Pictures that carry a code or a key (shared/picture.ts, shared/png.ts; M12): the golden fixtures
 * that pin the frozen format, the writer, the palettes and the reader's limits. What a picture
 * survives is in picture-damage.test.ts, and what must never read as one in picture-misreads.test.ts.
 */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { describe, test } from 'node:test';
import {
  PALETTES,
  type Palette,
  PICTURE_LAYOUTS,
  type PictureKind,
  type PictureSecret,
  pictureReadSize,
  pictureTiles,
  READ_TILE_PX,
  readPicture,
  TILE_PX,
  writePicture,
} from '../../../shared/picture.ts';
import { writePalettePng } from '../../../shared/png.ts';
import {
  atReadSize,
  GREY_FORMULAS,
  readPng,
  randomSecret as secretFrom,
  seeded,
} from '../../helpers/pictures.ts';

const FIXTURES = resolve(import.meta.dirname, '../../fixtures/pictures');
const GOLDEN = {
  drop: { kind: 'drop', code: 'WCKA-KP9D-0ZSF-F85F-CA5R' },
  key: { kind: 'key', key: 'ddk_c_geUbpgRAEw7r_9HsVmYw21PQpnVyIoGCo_NXDZ1lo' },
} as const satisfies Record<PictureKind, PictureSecret>;

const KINDS: readonly PictureKind[] = ['drop', 'key'];
const random = seeded(2026);
const randomSecret = (kind: PictureKind): PictureSecret => secretFrom(kind, random);

/** The level of each tile of a decoded PNG, read at the tile's centre. */
const tilesOf = (png: ReturnType<typeof readPng>, kind: PictureKind): number[] => {
  const { cols, rows } = PICTURE_LAYOUTS[kind];
  const out: number[] = [];
  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < cols; col++) {
      const x = col * TILE_PX + TILE_PX / 2;
      const y = row * TILE_PX + TILE_PX / 2;
      out.push(png.indices?.[y * png.width + x] ?? -1);
    }
  }
  return out;
};

describe('golden fixtures (the frozen format)', () => {
  for (const kind of KINDS) {
    test(`${kind}.png decodes to its ${kind === 'drop' ? 'code' : 'key'}`, async () => {
      const png = readPng(await readFile(resolve(FIXTURES, `${kind}.png`)));
      assert.deepEqual(readPicture(png), GOLDEN[kind]);
      assert.deepEqual(readPicture(atReadSize(png)), GOLDEN[kind]);
    });

    test(`${kind}.png has the tiles today's writer draws for it`, async () => {
      const png = readPng(await readFile(resolve(FIXTURES, `${kind}.png`)));
      assert.deepEqual(tilesOf(png, kind), [...pictureTiles(GOLDEN[kind])]);
    });
  }
});

describe('writing a picture', () => {
  for (const kind of KINDS) {
    test(`a ${kind} picture is a palette PNG with no metadata, every pixel its tile's level`, async () => {
      const secret = randomSecret(kind);
      const palette = PALETTES[kind][1] as Palette;
      const png = readPng(await writePicture(secret, { palette }));
      const { cols, rows } = PICTURE_LAYOUTS[kind];
      assert.deepEqual(png.chunks, ['IHDR', 'PLTE', 'IDAT', 'IEND']);
      assert.equal(png.width, cols * TILE_PX);
      assert.equal(png.height, rows * TILE_PX);
      assert.equal(png.colourType, 3);
      assert.equal(png.bitDepth, 2);
      assert.deepEqual(png.palette, palette);
      const tiles = pictureTiles(secret);
      let wrong = 0;
      for (let y = 0; y < png.height; y++) {
        for (let x = 0; x < png.width; x++) {
          const level = tiles[Math.floor(y / TILE_PX) * cols + Math.floor(x / TILE_PX)];
          if (png.indices?.[y * png.width + x] !== level) wrong++;
        }
      }
      assert.equal(wrong, 0);
      assert.deepEqual(readPicture(png), secret);
    });

    test(`a ${kind} picture takes its palette from its own family, by the random byte`, async () => {
      const family = PALETTES[kind];
      for (let byte = 0; byte < family.length + 2; byte++) {
        const png = Buffer.from(
          await writePicture(randomSecret(kind), { random: () => Uint8Array.of(byte) }),
        );
        const at = png.indexOf('PLTE') + 4;
        const colours = [0, 1, 2, 3].map((i) => [...png.subarray(at + i * 3, at + i * 3 + 3)]);
        assert.deepEqual(colours, family[byte % family.length]);
      }
    });
  }

  test('each kind’s four levels come out evenly mixed', () => {
    for (const kind of KINDS) {
      const counts = [0, 0, 0, 0];
      for (let i = 0; i < 50; i++) {
        for (const level of pictureTiles(randomSecret(kind)))
          counts[level] = (counts[level] ?? 0) + 1;
      }
      const total = counts.reduce((a, b) => a + b, 0);
      for (const count of counts)
        assert.ok(Math.abs(count / total - 0.25) < 0.02, `${kind}: ${counts}`);
    }
  });

  test('only a code in canonical form, or a well-formed key, can be drawn', () => {
    for (const code of [
      'wcka-kp9d-0zsf-f85f-ca5r',
      'WCKAKP9D0ZSFF85FCA5R',
      'WCKA-KP9D-0ZSF-F85F-CA5',
      'WCKA-KP9D-0ZSF-F85F-CA5RR',
      'LCKA-KP9D-0ZSF-F85F-CA5R',
      'UCKA-KP9D-0ZSF-F85F-CA5R',
      ' WCKA-KP9D-0ZSF-F85F-CA5R',
    ]) {
      assert.throws(() => pictureTiles({ kind: 'drop', code }), RangeError, code);
    }
    const key = GOLDEN.key.key;
    for (const bad of [
      key.replace('ddk_', 'DDK_'),
      key.slice(0, -1),
      `${key}A`,
      `${key.slice(0, -1)}p`, // non-canonical: the last character carries bits past the key
      key.replace('_', '/'),
    ]) {
      assert.throws(() => pictureTiles({ kind: 'key', key: bad }), RangeError, bad);
    }
  });

  test('the PNG writer: other bit depths read back, bad input refused', async () => {
    for (const colours of [2, 3, 16, 17, 256]) {
      const palette = Array.from(
        { length: colours },
        (_, i) => [i, 255 - i, (i * 7) & 255] as const,
      );
      const indexAt = (x: number, y: number) => (x * 3 + y * 5) % colours;
      const png = readPng(await writePalettePng(13, 7, palette, indexAt));
      assert.equal(png.bitDepth, colours <= 2 ? 1 : colours <= 4 ? 2 : colours <= 16 ? 4 : 8);
      for (let y = 0; y < 7; y++) {
        for (let x = 0; x < 13; x++) assert.equal(png.indices?.[y * 13 + x], indexAt(x, y));
      }
    }
    const grey: [number, number, number][] = [
      [0, 0, 0],
      [255, 255, 255],
    ];
    await assert.rejects(
      writePalettePng(0, 1, grey, () => 0),
      RangeError,
    );
    await assert.rejects(
      writePalettePng(1.5, 1, grey, () => 0),
      RangeError,
    );
    await assert.rejects(
      writePalettePng(2, 2, grey, () => 2),
      RangeError,
    );
    await assert.rejects(
      writePalettePng(2, 2, [[256, 0, 0]], () => 0),
      RangeError,
    );
    await assert.rejects(
      writePalettePng(2, 2, [], () => 0),
      RangeError,
    );
  });
});

describe('palettes', () => {
  test('each family’s count divides 256, so a random byte picks evenly', () => {
    for (const kind of KINDS) {
      assert.ok(PALETTES[kind].length > 1);
      assert.equal(256 % PALETTES[kind].length, 0, kind);
    }
  });

  test('every palette keeps its order, with clear gaps, under every way of turning it grey', () => {
    for (const kind of KINDS) {
      for (const [i, palette] of PALETTES[kind].entries()) {
        for (const [name, formula] of Object.entries(GREY_FORMULAS)) {
          const values = palette.map(([r, g, b]) => formula(r, g, b));
          const gaps = values.slice(1).map((v, k) => v - (values[k] ?? 0));
          // The reader's own measure (Rec. 601) gets the widest gaps.
          const least = name === 'rec601' ? 55 : 35;
          assert.ok(Math.min(...gaps) >= least, `${kind}[${i}] ${name}: ${values.map(Math.round)}`);
        }
      }
    }
  });

  test('drop pictures are coloured and key pictures grey, so people can tell them apart', () => {
    const spread = ([r, g, b]: readonly number[]): number =>
      Math.max(r ?? 0, g ?? 0, b ?? 0) - Math.min(r ?? 0, g ?? 0, b ?? 0);
    for (const palette of PALETTES.drop) {
      assert.ok(Math.max(...palette.map(spread)) >= 40, `${JSON.stringify(palette)} is too grey`);
    }
    for (const palette of PALETTES.key) {
      assert.ok(Math.max(...palette.map(spread)) <= 16, `${JSON.stringify(palette)} is coloured`);
    }
  });
});

describe('reading a picture', () => {
  test('pictureReadSize: the grid from the aspect ratio, 16 px a tile', () => {
    assert.deepEqual(pictureReadSize(1024, 1024), { width: 256, height: 256 });
    assert.deepEqual(pictureReadSize(1024, 1280), { width: 256, height: 320 });
    assert.deepEqual(pictureReadSize(320, 320), { width: 256, height: 256 });
    assert.deepEqual(pictureReadSize(320, 400), { width: 256, height: 320 });
    assert.deepEqual(pictureReadSize(319, 400), { width: 256, height: 320 }); // rounded when scaled
    assert.deepEqual(pictureReadSize(1023, 1024), { width: 256, height: 256 });
    assert.equal(READ_TILE_PX, 16);
    for (const [w, h] of [
      [1280, 1024], // a key picture on its side
      [1024, 1150],
      [1000, 800],
      [4032, 3024], // a phone photo
      [3024, 4032],
      [60, 60], // too few pixels a tile
      [64, 79],
      [0, 0],
      [Number.NaN, 10],
    ] as const) {
      assert.equal(pictureReadSize(w, h), null, `${w}×${h}`);
    }
  });

  test('pixel data that isn’t RGBA of the stated size is refused', () => {
    assert.throws(() => readPicture({ width: 256, height: 256, data: new Uint8Array(10) }));
  });
});
