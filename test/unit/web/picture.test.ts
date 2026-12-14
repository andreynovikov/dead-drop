/** Pictures in the page (web/src/core/picture.ts; M12): what one holds, and a new one's name. */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { PALETTES, type Palette, READ_TILE_PX } from '../../../shared/picture.ts';
import { pictureFileName, readPictureSecret } from '../../../web/src/core/picture.ts';
import { blank, renderPicture } from '../../helpers/pictures.ts';

describe('readPictureSecret', () => {
  test('a drop picture gives its code as a password, ready to open the drop', () => {
    const code = 'WCKA-KP9D-0ZSF-F85F-CA5R';
    const image = renderPicture({ kind: 'drop', code }, PALETTES.drop[0] as Palette, READ_TILE_PX);
    assert.deepEqual(readPictureSecret(image), { kind: 'drop', password: code });
  });

  test('a key picture gives its upload key', () => {
    const key = 'ddk_c_geUbpgRAEw7r_9HsVmYw21PQpnVyIoGCo_NXDZ1lo';
    const image = renderPicture({ kind: 'key', key }, PALETTES.key[0] as Palette, READ_TILE_PX);
    assert.deepEqual(readPictureSecret(image), { kind: 'key', key });
  });

  test('anything else holds nothing', () => {
    assert.deepEqual(readPictureSecret(blank(256, 256)), { kind: 'none' });
    assert.deepEqual(readPictureSecret(blank(256, 320)), { kind: 'none' });
    assert.deepEqual(readPictureSecret(blank(300, 200)), { kind: 'none' });
  });
});

describe('pictureFileName', () => {
  test('is a phone’s plain image name, in local time', () => {
    assert.equal(pictureFileName(new Date(2026, 11, 14, 15, 30, 12)), 'IMG_20261214_153012.png');
    assert.equal(pictureFileName(new Date(2027, 0, 2, 3, 4, 5)), 'IMG_20270102_030405.png');
  });
});
