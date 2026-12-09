/**
 * BlobSink (review M10): the file comes out whole and in order however it's folded, and the sink lets
 * go of the chunks it has folded, so the page never holds the whole file twice.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { BlobSink } from '../../../web/src/core/download.ts';

setFlagsFromString('--expose-gc');
const gc = runInNewContext('gc') as () => void;

const chunk = (length: number, fill: number) => new Uint8Array(length).fill(fill);

async function contents(sink: BlobSink): Promise<Uint8Array> {
  return new Uint8Array(await sink.blob().arrayBuffer());
}

test('the Blob holds every chunk in order, whatever the fold size', async () => {
  const lengths = [5, 0, 13, 7, 1, 20, 3];
  const expected = Uint8Array.from(lengths.flatMap((length, i) => Array(length).fill(i + 1)));
  for (const foldBytes of [1, 6, 13, 20, 1000]) {
    const sink = new BlobSink('text/plain', foldBytes);
    for (const [i, length] of lengths.entries()) await sink.write(chunk(length, i + 1));
    await sink.close();
    assert.deepEqual(await contents(sink), expected, `fold every ${foldBytes} B`);
    assert.equal(sink.blob().type, 'text/plain');
  }
});

test('an empty file gives an empty Blob of its type; an aborted one gives none', async () => {
  const empty = new BlobSink('text/plain', 4);
  await empty.close();
  assert.equal(empty.blob().size, 0);
  assert.equal(empty.blob().type, 'text/plain');

  const aborted = new BlobSink('', 4);
  for (let i = 0; i < 3; i++) await aborted.write(chunk(3, i));
  await aborted.abort();
  assert.throws(() => aborted.blob(), /has not finished/);
});

test('the sink holds less than one fold of chunks besides its Blob', async () => {
  const refs: WeakRef<Uint8Array>[] = [];
  const tracked = (fill: number) => {
    const bytes = chunk(400, fill);
    refs.push(new WeakRef(bytes));
    return bytes;
  };
  /** The indexes of the chunks still reachable after a full collection. */
  const reachable = async () => {
    // A WeakRef keeps its target until the current job ends.
    await new Promise((resolve) => setImmediate(resolve));
    gc();
    return refs.flatMap((ref, i) => (ref.deref() ? [i] : []));
  };

  const sink = new BlobSink('', 1000);
  for (let i = 0; i < 7; i++) await sink.write(tracked(i));
  // Folded after chunks 2 (1200 B) and 5: only chunk 6 is still held as it came.
  assert.deepEqual(await reachable(), [6]);
  await sink.close();
  assert.deepEqual(await reachable(), []);
  assert.deepEqual(
    await contents(sink),
    Uint8Array.from({ length: 7 * 400 }, (_, i) => Math.floor(i / 400)),
  );
});
