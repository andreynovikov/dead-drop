/**
 * Chunks as PNG files on the wire (cover mode, M14; the format is shared/png-chunk.ts): an upload's
 * PNG is unwrapped as it streams to disk, a download wrapped as it streams from disk. The store,
 * the quotas and the records see only the chunk's own bytes.
 */
import { PngChunkError, PngChunkReader, PngChunkWriter } from '../../shared/png-chunk.ts';
import { ApiError } from '../domain/errors.ts';

/**
 * The chunk of `length` bytes inside an uploaded PNG, piece by piece. Anything but the PNG the
 * page writes fails with BAD_CHUNK at its first wrong byte; a body that breaks off fails as it did.
 */
export async function* unwrapPngChunk(
  body: AsyncIterable<Uint8Array>,
  length: number,
): AsyncGenerator<Uint8Array> {
  const reader = new PngChunkReader(length);
  try {
    for await (const piece of body) yield* reader.read(piece);
    reader.end();
  } catch (err) {
    if (err instanceof PngChunkError) throw new ApiError('BAD_CHUNK', 'Not the expected image');
    throw err;
  }
}

/** A chunk of `length` bytes, read from `source`, as its PNG. */
export async function* wrapPngChunk(
  source: AsyncIterable<Uint8Array>,
  length: number,
): AsyncGenerator<Uint8Array> {
  const writer = new PngChunkWriter(length);
  for await (const piece of source) yield writer.write(piece);
  yield writer.end();
}
