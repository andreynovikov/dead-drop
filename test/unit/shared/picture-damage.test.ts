/**
 * What a picture survives (M12): noise, fewer levels, scaling down and every way of turning it grey,
 * simulated on pixel arrays. Real codecs (JPEG, WebP, HEIC) are in the golden fixtures and in
 * e2e/picture.spec.ts.
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  PALETTES,
  type Palette,
  type PictureKind,
  READ_TILE_PX,
  readPicture,
  TILE_PX,
} from '../../../shared/picture.ts';
import {
  addNoise,
  atReadSize,
  GREY_FORMULAS,
  quantise,
  type Rgba,
  renderPicture as render,
  resize,
  randomSecret as secretFrom,
  seeded,
  toGrey,
} from '../../helpers/pictures.ts';

const KINDS: readonly PictureKind[] = ['drop', 'key'];
const random = seeded(2027);
const randomSecret = (kind: PictureKind) => secretFrom(kind, random);

describe('reading a damaged picture', () => {
  for (const kind of KINDS) {
    test(`${kind}: 100 random secrets in every palette of the family round-trip`, () => {
      for (let i = 0; i < 100; i++) {
        const secret = randomSecret(kind);
        const palette = PALETTES[kind][i % PALETTES[kind].length] as Palette;
        assert.deepEqual(readPicture(render(secret, palette, READ_TILE_PX)), secret);
      }
    });

    test(`${kind}: survives noise, fewer levels, scaling down to 320 and 160 px, and grey`, () => {
      // The first and last of the family; the palettes' own test covers every palette's gaps.
      const family = PALETTES[kind];
      for (const p of [0, family.length - 1]) {
        const palette = family[p] as Palette;
        const secret = randomSecret(kind);
        const full = render(secret, palette, TILE_PX);
        const scaled = (width: number) =>
          resize(full, width, Math.round((full.height * width) / full.width));
        const damaged: Record<string, Rgba> = {
          'noise σ 25': addNoise(full, 25, p),
          'quantised to steps of 32': quantise(full, 32),
          '320 px': scaled(320),
          '160 px, noise σ 15': addNoise(scaled(160), 15, p),
          '320 px, grey (average), noise σ 10': addNoise(
            toGrey(scaled(320), GREY_FORMULAS.average ?? ((r) => r)),
            10,
            p,
          ),
          ...Object.fromEntries(
            Object.entries(GREY_FORMULAS).map(([name, f]) => [`grey (${name})`, toGrey(full, f)]),
          ),
        };
        for (const [what, image] of Object.entries(damaged)) {
          assert.deepEqual(readPicture(atReadSize(image)), secret, `palette ${p}, ${what}`);
        }
      }
    });
  }
});
