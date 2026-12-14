/**
 * A chunk of a transfer as a PNG file (M14: cover mode sends every chunk this way, both ways).
 *
 * An 8-bit greyscale image PNG_CHUNK_WIDTH pixels wide, with as many rows as the chunk needs: each
 * row is filter byte 0 and PNG_CHUNK_WIDTH bytes of the chunk, the last row padded with zeros. The
 * rows sit in zlib stored blocks (nothing is compressed) in one IDAT, between IHDR and IEND. A
 * proxy that checks the bytes against `image/png` finds a valid PNG; one that decodes it finds
 * noise.
 *
 * Everything but the chunk's own bytes and the two checksums follows from the chunk's length,
 * which shared/layout.ts gives both ends. So both walk the same sequence of runs: the writer fills
 * them in, and the reader refuses the first byte that isn't what the writer would have written.
 * Both work piece by piece, for the server's streams, and whole, for the page.
 */
import { adler32, crc32 } from './checksums.ts';
import type { Bytes } from './encoding.ts';

/** Pixels in a row, and so bytes of the chunk in each. */
export const PNG_CHUNK_WIDTH = 2048;
/** A row of the image: its filter byte, then its pixels. */
const ROW = PNG_CHUNK_WIDTH + 1;
/** The most a stored deflate block holds. */
const STORED_BLOCK = 65_535;
const SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
/** zlib's header: deflate with a 32 KiB window, no dictionary, "fastest"; a multiple of 31. */
const ZLIB_HEADER = [0x78, 0x01];
const GREYSCALE = 0;

/** What isn't the PNG the writer makes for a chunk of that length. */
export class PngChunkError extends Error {
  override readonly name = 'PngChunkError';
}

function rows(length: number): number {
  if (!Number.isSafeInteger(length) || length < 0) {
    throw new RangeError(`invalid chunk length: ${length}`);
  }
  return Math.max(1, Math.ceil(length / PNG_CHUNK_WIDTH));
}

/** The zlib stream's length for a chunk of `length` bytes. */
function zlibLength(length: number): number {
  const raw = rows(length) * ROW;
  return ZLIB_HEADER.length + 5 * Math.ceil(raw / STORED_BLOCK) + raw + 4;
}

/** The PNG's length for a chunk of `length` bytes: about 0.1 % more. */
export function pngChunkLength(length: number): number {
  // Signature, IHDR (13 bytes of data), IDAT's length, type, data and CRC, IEND.
  return SIGNATURE.length + 25 + 8 + zlibLength(length) + 4 + 12;
}

const u32 = (value: number): number[] => [
  (value >>> 24) & 0xff,
  (value >>> 16) & 0xff,
  (value >>> 8) & 0xff,
  value & 0xff,
];

const ascii = (text: string): number[] => [...text].map((c) => c.charCodeAt(0));

/** A whole PNG chunk (length, type, data, CRC); only IHDR and IEND are built this way. */
function pngPart(type: string, data: readonly number[]): number[] {
  const typed = [...ascii(type), ...data];
  return [...u32(data.length), ...typed, ...u32(crc32(Uint8Array.from(typed)))];
}

/**
 * A run of the PNG's bytes. `fixed` bytes follow from the length alone (checksums are made fixed
 * when their run comes up, once everything they cover has passed); `data` is the chunk's own;
 * `zeros` pad the last row. `crc` marks the bytes IDAT's CRC covers, `adler` those zlib's covers.
 */
interface FixedRun {
  readonly kind: 'fixed';
  readonly bytes: Uint8Array;
  readonly crc: boolean;
  readonly adler: boolean;
}
interface SpanRun {
  readonly kind: 'data' | 'zeros';
  readonly count: number;
}
type Run = FixedRun | SpanRun | { readonly kind: 'adler' } | { readonly kind: 'crc' };

const fixed = (bytes: readonly number[], crc = false, adler = false): FixedRun => ({
  kind: 'fixed',
  bytes: Uint8Array.from(bytes),
  crc,
  adler,
});

const FILTER = fixed([0], true, true);

function* runsFor(length: number): Generator<Run> {
  const height = rows(length);
  const raw = height * ROW;
  const blocks = Math.ceil(raw / STORED_BLOCK);
  const header = [...u32(PNG_CHUNK_WIDTH), ...u32(height), 8, GREYSCALE, 0, 0, 0];
  yield fixed([...SIGNATURE, ...pngPart('IHDR', header), ...u32(zlibLength(length))]);
  yield fixed([...ascii('IDAT'), ...ZLIB_HEADER], true);
  let at = 0; // in the raw image data: filter bytes and rows
  for (let block = 0; block < blocks; block++) {
    const end = at + Math.min(STORED_BLOCK, raw - at);
    const size = end - at;
    const last = block === blocks - 1 ? 1 : 0;
    yield fixed([last, size & 0xff, size >>> 8, ~size & 0xff, (~size >>> 8) & 0xff], true);
    while (at < end) {
      const column = at % ROW;
      if (column === 0) {
        yield FILTER;
        at++;
        continue;
      }
      const span = Math.min(end, at - column + ROW) - at; // to the row's end or the block's
      const offset = Math.floor(at / ROW) * PNG_CHUNK_WIDTH + column - 1;
      const data = Math.max(0, Math.min(span, length - offset));
      if (data > 0) yield { kind: 'data', count: data };
      if (span > data) yield { kind: 'zeros', count: span - data };
      at += span;
    }
  }
  yield { kind: 'adler' };
  yield { kind: 'crc' };
  yield fixed(pngPart('IEND', []));
}

/** Walks the runs of one chunk's PNG, keeping both checksums. */
class Walk {
  private readonly runs: Iterator<Run>;
  /** The current run, with checksums made fixed; undefined once the PNG is complete. */
  run: FixedRun | SpanRun | undefined;
  /** Bytes of the current run already passed. */
  used = 0;
  private crc = 0;
  private adler = 1;

  constructor(length: number) {
    this.runs = runsFor(length);
    this.next();
  }

  /** The run's bytes from `used` on that `count` covers have passed. */
  pass(bytes: Uint8Array): void {
    const run = this.run;
    if (!run) return;
    if (run.kind !== 'fixed' || run.crc) this.crc = crc32(bytes, this.crc);
    if (run.kind !== 'fixed' || run.adler) this.adler = adler32(bytes, this.adler);
    this.used += bytes.length;
    if (this.used === (run.kind === 'fixed' ? run.bytes.length : run.count)) this.next();
  }

  private next(): void {
    this.used = 0;
    const result = this.runs.next();
    if (result.done) {
      this.run = undefined;
      return;
    }
    const run = result.value;
    // zlib's checksum is inside IDAT, so its bytes count towards the CRC.
    if (run.kind === 'adler') this.run = fixed(u32(this.adler), true);
    else if (run.kind === 'crc') this.run = fixed(u32(this.crc));
    else this.run = run;
  }
}

/** Writes a chunk's PNG as the chunk's bytes arrive. */
export class PngChunkWriter {
  private readonly walk: Walk;

  constructor(length: number) {
    this.walk = new Walk(length);
  }

  /** The PNG's bytes up to the end of `piece`, the chunk's next bytes. */
  write(piece: Uint8Array): Bytes {
    const parts: Uint8Array[] = [];
    this.pump(piece, (part) => parts.push(part));
    return join(parts);
  }

  /** The rest of the PNG, once the chunk's bytes are all in. */
  end(): Bytes {
    const parts: Uint8Array[] = [];
    this.pump(new Uint8Array(0), (part) => parts.push(part));
    if (this.walk.run) throw new RangeError('the chunk is shorter than its length');
    return join(parts);
  }

  /** Hands `sink` the PNG's bytes, `piece` included, up to the next of the chunk's bytes. */
  pump(piece: Uint8Array, sink: (part: Uint8Array) => void): void {
    const walk = this.walk;
    let taken = 0;
    for (let run = walk.run; run; run = walk.run) {
      let part: Uint8Array;
      if (run.kind === 'fixed') part = run.bytes.subarray(walk.used);
      else if (run.kind === 'zeros') part = new Uint8Array(run.count - walk.used);
      else {
        if (taken === piece.length) return;
        part = piece.subarray(taken, taken + run.count - walk.used);
        taken += part.length;
      }
      walk.pass(part);
      sink(part);
    }
    if (taken < piece.length) throw new RangeError('the chunk is longer than its length');
  }
}

/** Reads a chunk out of its PNG as the PNG's bytes arrive, refusing anything else. */
export class PngChunkReader {
  private readonly walk: Walk;
  /** PNG bytes read so far, for the error's message. */
  private offset = 0;

  constructor(length: number) {
    this.walk = new Walk(length);
  }

  /** The chunk's bytes in `piece`, the PNG's next bytes. Throws PngChunkError at a wrong one. */
  read(piece: Uint8Array): Uint8Array[] {
    const parts: Uint8Array[] = [];
    this.pump(piece, (part) => parts.push(part));
    return parts;
  }

  /** Throws PngChunkError if the PNG isn't complete. */
  end(): void {
    if (this.walk.run) throw new PngChunkError(`the image ends early, after ${this.offset} bytes`);
  }

  /** Hands `sink` the chunk's bytes in `piece`. */
  pump(piece: Uint8Array, sink: (part: Uint8Array) => void): void {
    const walk = this.walk;
    let taken = 0;
    while (taken < piece.length) {
      const run = walk.run;
      if (!run) throw new PngChunkError(`bytes after the image's end, at ${this.offset}`);
      const count = (run.kind === 'fixed' ? run.bytes.length : run.count) - walk.used;
      const part = piece.subarray(taken, taken + count);
      if (run.kind === 'fixed') {
        const expected = run.bytes.subarray(walk.used, walk.used + part.length);
        const wrong = part.findIndex((byte, i) => byte !== expected[i]);
        if (wrong >= 0) throw new PngChunkError(`an unexpected byte at ${this.offset + wrong}`);
      } else if (run.kind === 'zeros') {
        const wrong = part.findIndex((byte) => byte !== 0);
        if (wrong >= 0)
          throw new PngChunkError(`padding that isn't zero at ${this.offset + wrong}`);
      } else {
        sink(part);
      }
      walk.pass(part);
      taken += part.length;
      this.offset += part.length;
    }
  }
}

function join(parts: readonly Uint8Array[]): Bytes {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/** A whole chunk's PNG. */
export function encodePngChunk(chunk: Uint8Array): Bytes {
  const out = new Uint8Array(pngChunkLength(chunk.length));
  let at = 0;
  const writer = new PngChunkWriter(chunk.length);
  const sink = (part: Uint8Array): void => {
    out.set(part, at);
    at += part.length;
  };
  writer.pump(chunk, sink);
  writer.pump(new Uint8Array(0), sink);
  return out;
}

/** The chunk of `length` bytes a whole PNG carries. Throws PngChunkError for anything else. */
export function decodePngChunk(png: Uint8Array, length: number): Bytes {
  if (png.length !== pngChunkLength(length)) {
    throw new PngChunkError(`${png.length} bytes, not ${pngChunkLength(length)}`);
  }
  const out = new Uint8Array(length);
  let at = 0;
  const reader = new PngChunkReader(length);
  reader.pump(png, (part) => {
    out.set(part, at);
    at += part.length;
  });
  reader.end();
  return out;
}
