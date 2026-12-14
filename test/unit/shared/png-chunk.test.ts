/**
 * A chunk as a PNG (shared/png-chunk.ts, M14): what the writer makes is a PNG that Node's zlib
 * reads, its pixels are the chunk, and the reader refuses a byte the writer wouldn't have written.
 */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { crc32 as crc32Of, deflateSync } from 'node:zlib';
import { TAG_BYTES } from '../../../shared/contract.ts';
import { CIPHER_CHUNK_SIZE } from '../../../shared/layout.ts';
import {
  decodePngChunk,
  encodePngChunk,
  PNG_CHUNK_WIDTH,
  PngChunkError,
  PngChunkReader,
  PngChunkWriter,
  pngChunkLength,
} from '../../../shared/png-chunk.ts';
import { readPng } from '../../helpers/pictures.ts';

const random = (length: number) => new Uint8Array(randomBytes(length));

/**
 * Lengths a chunk takes: the empty final chunk's tag alone, a byte, nothing, a row's edges, a
 * stored block's edge, and a full chunk.
 */
const LENGTHS = [
  TAG_BYTES,
  1,
  0,
  PNG_CHUNK_WIDTH - 1,
  PNG_CHUNK_WIDTH,
  PNG_CHUNK_WIDTH + 1,
  31 * PNG_CHUNK_WIDTH, // 31 rows: 63 519 bytes of image data, one stored block
  32 * PNG_CHUNK_WIDTH, // 32 rows: 65 568 bytes, two blocks
  CIPHER_CHUNK_SIZE,
];

/** `bytes` cut at random points, some of them empty. */
function pieces(bytes: Uint8Array, count: number): Uint8Array[] {
  const cuts = [
    0,
    bytes.length,
    ...Array.from({ length: count }, () => randomBytes(4).readUInt32BE() % (bytes.length + 1)),
  ];
  cuts.sort((a, b) => a - b);
  return cuts.slice(1).map((end, i) => bytes.subarray(cuts[i], end));
}

function concat(parts: readonly Uint8Array[]): Buffer {
  return Buffer.concat(
    parts.map((part) => Buffer.from(part.buffer, part.byteOffset, part.byteLength)),
  );
}

test('the PNG’s length follows from the chunk’s, about 0.1 % more for a full chunk', () => {
  for (const length of LENGTHS) {
    assert.equal(encodePngChunk(random(length)).length, pngChunkLength(length), `${length} bytes`);
  }
  // Signature 8, IHDR 25, IDAT 12 + zlib (2 + 5 per block + rows + 4), IEND 12.
  assert.equal(pngChunkLength(0), 8 + 25 + 12 + (2 + 5 + 2049 + 4) + 12);
  assert.equal(pngChunkLength(CIPHER_CHUNK_SIZE), 4_198_789);
  assert.ok(pngChunkLength(CIPHER_CHUNK_SIZE) / CIPHER_CHUNK_SIZE < 1.0011);
  for (const bad of [-1, 0.5, Number.NaN, 2 ** 53]) {
    assert.throws(() => pngChunkLength(bad), RangeError, String(bad));
  }
});

test('Node’s zlib reads the PNG: an 8-bit grey image 2048 wide, whose pixels are the chunk', () => {
  for (const length of LENGTHS) {
    const chunk = random(length);
    const png = encodePngChunk(chunk);
    const image = readPng(png);
    assert.deepEqual(image.chunks, ['IHDR', 'IDAT', 'IEND'], `${length} bytes`);
    assert.equal(image.width, PNG_CHUNK_WIDTH);
    assert.equal(image.height, Math.max(1, Math.ceil(length / PNG_CHUNK_WIDTH)));
    assert.equal(image.bitDepth, 8);
    assert.equal(image.colourType, 0);
    const grey = Buffer.alloc(image.width * image.height);
    for (let i = 0; i < grey.length; i++) grey[i] = image.data[i * 4] ?? -1;
    assert.ok(grey.subarray(0, length).equals(chunk), `${length} bytes: the pixels`);
    assert.ok(
      grey.subarray(length).every((pixel) => pixel === 0),
      `${length} bytes: the padding`,
    );
  }
});

test('a chunk survives the round trip, whole and in pieces of any size', () => {
  for (const length of LENGTHS) {
    const chunk = random(length);
    const png = encodePngChunk(chunk);
    assert.ok(Buffer.from(decodePngChunk(png, length)).equals(chunk), `${length} bytes, whole`);

    const writer = new PngChunkWriter(length);
    const written = concat([...pieces(chunk, 7).map((piece) => writer.write(piece)), writer.end()]);
    assert.ok(written.equals(png), `${length} bytes: written in pieces`);

    const reader = new PngChunkReader(length);
    const read = concat(pieces(png, 7).flatMap((piece) => reader.read(piece)));
    reader.end();
    assert.ok(read.equals(chunk), `${length} bytes: read in pieces`);
  }
});

test('the reader hands on the chunk as it arrives, not at the end', () => {
  const chunk = random(3 * PNG_CHUNK_WIDTH);
  const png = encodePngChunk(chunk);
  const reader = new PngChunkReader(chunk.length);
  // The signature, IHDR, IDAT's length and type, zlib's header and the block's: 48 bytes. Then up
  // to the second row's last pixel: two rows are out, long before the checksums arrive.
  const read = concat(reader.read(png.subarray(0, 48 + 2 * (PNG_CHUNK_WIDTH + 1))));
  assert.ok(read.equals(chunk.subarray(0, 2 * PNG_CHUNK_WIDTH)));
});

test('the writer refuses more or fewer bytes than the length it was given', () => {
  const longer = new PngChunkWriter(10);
  assert.throws(() => longer.write(random(11)), RangeError);
  const shorter = new PngChunkWriter(10);
  shorter.write(random(9));
  assert.throws(() => shorter.end(), RangeError);
});

/** Every way to refuse `png`: whole, and fed to a reader in pieces. */
function assertRefused(png: Uint8Array, length: number, what: string): void {
  assert.throws(() => decodePngChunk(png, length), PngChunkError, `${what}, whole`);
  const reader = new PngChunkReader(length);
  assert.throws(
    () => {
      for (const piece of pieces(png, 5)) reader.read(piece);
      reader.end();
    },
    PngChunkError,
    `${what}, in pieces`,
  );
}

test('a change to any bit anywhere is refused', () => {
  const length = 5000; // three rows, the last one padded
  const png = encodePngChunk(random(length));
  for (let at = 0; at < png.length; at++) {
    for (const bit of [0x01, 0x80]) {
      const copy = png.slice();
      copy[at] = (copy[at] ?? 0) ^ bit;
      assert.throws(() => decodePngChunk(copy, length), PngChunkError, `byte ${at}, bit ${bit}`);
    }
  }
  // And in pieces, for a sample of them.
  for (const at of [0, 16, 30, 43, 48, 100, png.length - 21, png.length - 18, png.length - 1]) {
    const copy = png.slice();
    copy[at] = (copy[at] ?? 0) ^ 0x10;
    assertRefused(copy, length, `byte ${at}`);
  }
});

test('anything but the exact PNG is refused, though it be a valid image of the same chunk', () => {
  const length = 5000;
  const chunk = random(length);
  chunk[length - 1] = 0xff; // so the chunk one byte shorter differs in the padding
  const png = encodePngChunk(chunk);
  const end = png.length;
  const ihdrEnd = 8 + 25;

  // The same pixels, compressed, as any encoder would write them.
  const raw = Buffer.alloc(3 * (PNG_CHUNK_WIDTH + 1));
  for (let row = 0; row < 3; row++) {
    raw.set(
      chunk.subarray(row * PNG_CHUNK_WIDTH, (row + 1) * PNG_CHUNK_WIDTH),
      row * (PNG_CHUNK_WIDTH + 1) + 1,
    );
  }
  const deflated = deflateSync(raw); // Node's CRC below, too: independent of shared/checksums.ts
  const idat = Buffer.alloc(12 + deflated.length);
  idat.writeUInt32BE(deflated.length);
  idat.write('IDAT', 4, 'latin1');
  deflated.copy(idat, 8);
  idat.writeUInt32BE(crc32Of(idat.subarray(4, 8 + deflated.length)), 8 + deflated.length);
  const compressed = Buffer.concat([png.subarray(0, ihdrEnd), idat, png.subarray(end - 12)]);
  assert.equal(readPng(compressed).height, 3); // a valid PNG…

  // A text chunk after IHDR, as image tools add.
  const text = Buffer.from('tEXtComment\0hi', 'latin1');
  const textChunk = Buffer.alloc(text.length + 8);
  textChunk.writeUInt32BE(text.length - 4);
  text.copy(textChunk, 4);
  textChunk.writeUInt32BE(crc32Of(text), 4 + text.length);
  const withText = Buffer.concat([png.subarray(0, ihdrEnd), textChunk, png.subarray(ihdrEnd)]);
  assert.equal(readPng(withText).height, 3);

  const cases: [string, Uint8Array, number][] = [
    ['compressed', compressed, length],
    ['with a text chunk', withText, length],
    ['a byte short', png.subarray(0, end - 1), length],
    ['a byte more', Buffer.concat([png, Buffer.from([0])]), length],
    ['empty', new Uint8Array(0), length],
    ['the raw chunk', chunk, length],
    ['read as one byte shorter', png, length - 1],
    ['read as a row longer', png, length + PNG_CHUNK_WIDTH],
  ];
  for (const [what, body, as] of cases) assertRefused(body, as, what);
});
