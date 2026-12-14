/**
 * Reed–Solomon (shared/reed-solomon.ts), part of the frozen picture format: the encoder against
 * published QR code vectors (same field, same generator), and the decoder against random damage up
 * to its limit (corrected) and one past it (refused, never miscorrected).
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { rsDecode, rsEncode } from '../../../shared/reed-solomon.ts';
import { seeded } from '../../helpers/pictures.ts';

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex');
const fromHex = (text: string): Uint8Array => new Uint8Array(Buffer.from(text, 'hex'));

describe('Reed–Solomon encoder: published vectors', () => {
  // Each is a version 1-M QR code: 16 data codewords and 10 error correction codewords.
  const vectors = [
    {
      source: 'ISO/IEC 18004, annex I: "01234567"',
      data: '10200c56618 0ec11ec11ec11ec11ec11'.replaceAll(' ', ''),
      parity: 'a524d4c1ed36c7872c55',
    },
    {
      source: 'thonky.com QR code tutorial: "HELLO WORLD"',
      data: '205b0b78d172dc4d4340ec11ec11ec11',
      parity: 'c4232777ebd7e7e25d17',
    },
    {
      source: 'Wikiversity, Reed–Solomon codes for coders: "hello world"',
      data: '40d2754776173206272696c6c69670ec',
      parity: 'bc2a90136bafeffd4be0',
    },
  ];
  for (const { source, data, parity } of vectors) {
    test(source, () => {
      const word = rsEncode(fromHex(data), 10);
      assert.equal(hex(word), data + parity);
    });
  }
});

describe('Reed–Solomon decoder', () => {
  const random = seeded(12);
  const bytes = (n: number): Uint8Array =>
    Uint8Array.from({ length: n }, () => (random() * 256) | 0);
  /** Changes `count` distinct bytes, each to another value. */
  const damage = (word: Uint8Array, count: number): Uint8Array => {
    const out = word.slice();
    const places = new Set<number>();
    while (places.size < count) places.add((random() * word.length) | 0);
    for (const i of places) out[i] = (out[i] ?? 0) ^ (1 + ((random() * 255) | 0));
    return out;
  };

  // The two picture codes, and a QR code's.
  const codes = [
    { name: 'drop picture, (64, 13)', data: 13, parity: 51 },
    { name: 'key picture, (80, 33)', data: 33, parity: 47 },
    { name: 'QR 1-M, (26, 16)', data: 16, parity: 10 },
  ];
  for (const { name, data, parity } of codes) {
    const limit = Math.floor(parity / 2);

    test(`${name}: a clean codeword decodes to itself`, () => {
      const word = rsEncode(bytes(data), parity);
      assert.equal(word.length, data + parity);
      assert.deepEqual(rsDecode(word, parity), word);
    });

    test(`${name}: any 1 to ${limit} wrong bytes are corrected`, () => {
      for (let trial = 0; trial < 300; trial++) {
        const word = rsEncode(bytes(data), parity);
        const errors = 1 + (trial % limit);
        const damaged = damage(word, errors);
        const before = hex(damaged);
        assert.equal(hex(rsDecode(damaged, parity) ?? new Uint8Array()), hex(word), `${errors}`);
        assert.equal(hex(damaged), before, 'the input is left as it was');
      }
    });

    test(`${name}: ${limit + 1} wrong bytes are refused, never miscorrected`, () => {
      for (let trial = 0; trial < 300; trial++) {
        const word = rsEncode(bytes(data), parity);
        assert.equal(rsDecode(damage(word, limit + 1), parity), null);
      }
    });
  }

  test('errors in the parity only, at the very ends, and in every byte of a burst', () => {
    const word = rsEncode(bytes(13), 51);
    for (const places of [
      [63],
      [0],
      [0, 63],
      [13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35],
      Array.from({ length: 25 }, (_, i) => 39 + i),
    ]) {
      const damaged = word.slice();
      for (const i of places) damaged[i] = (damaged[i] ?? 0) ^ 0x5a;
      assert.deepEqual(rsDecode(damaged, 51), word, places.join());
    }
  });

  test('random words are refused', () => {
    for (let trial = 0; trial < 500; trial++) {
      assert.equal(rsDecode(bytes(64), 51), null);
      assert.equal(rsDecode(bytes(80), 47), null);
    }
  });

  test('sizes it can’t work with are refused', () => {
    assert.throws(() => rsEncode(new Uint8Array(10), 1), RangeError);
    assert.throws(() => rsEncode(new Uint8Array(10), 2.5), RangeError);
    assert.throws(() => rsEncode(new Uint8Array(250), 10), RangeError);
    assert.throws(() => rsDecode(new Uint8Array(256), 10), RangeError);
    assert.throws(() => rsDecode(new Uint8Array(10), 10), RangeError);
  });
});
