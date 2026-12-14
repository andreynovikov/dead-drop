# Golden pictures (M12)

The picture format is frozen like crypto format v1: a picture someone holds must keep working with every
later version. These files pin it. Never regenerate them; a change that stops one decoding is a format change.

| File         | What it is                                                                           | Holds                                             |
| ------------ | ------------------------------------------------------------------------------------ | ------------------------------------------------- |
| `drop.png`   | A drop picture as `writePicture` wrote it on 2026-12-14 (palette `PALETTES.drop[2]`) | `WCKA-KP9D-0ZSF-F85F-CA5R`                        |
| `key.png`    | A key picture as `writePicture` wrote it on 2026-12-14 (palette `PALETTES.key[1]`)   | `ddk_c_geUbpgRAEw7r_9HsVmYw21PQpnVyIoGCo_NXDZ1lo` |
| `*-q50.jpg`  | The PNG recompressed as JPEG, quality 50, 4:2:0, metadata stripped                   | the same                                          |
| `*-heic.jpg` | The PNG saved as HEIC (quality 50), then converted to JPEG (quality 80), as iOS does | the same                                          |
| `*-q50.webp` | The PNG recompressed as lossy WebP, quality 50, metadata stripped                    | the same                                          |

The others came from ImageMagick 7 with libjpeg-turbo 2.1.5, libheif 1.23.6 and libwebp 1.5.0:
`magick drop.png -strip -quality 50 drop-q50.jpg`,
`magick drop.png -quality 50 drop.heic && magick drop.heic -strip -quality 80 drop-heic.jpg`, and
`magick drop.png -strip -quality 50 drop-q50.webp`. WebKit can't encode WebP from a canvas, so these
are its WebP copies.

`test/unit/shared/picture.test.ts` reads the PNGs with Node's zlib; Node has no JPEG or WebP decoder,
so `e2e/picture.spec.ts` reads every file in each browser.
