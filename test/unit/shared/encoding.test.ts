import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { describe, test } from 'node:test';
import {
  base64urlDecode,
  base64urlEncode,
  bytesToHex,
  concatBytes,
  EncodingError,
  hexToBytes,
  utf8Decode,
  utf8Encode,
} from '../../../shared/encoding.ts';

describe('base64url', () => {
  test('matches Buffer for every length 0..100', () => {
    for (let len = 0; len <= 100; len++) {
      const bytes = new Uint8Array(randomBytes(len));
      const encoded = base64urlEncode(bytes);
      assert.equal(encoded, Buffer.from(bytes).toString('base64url'), `len ${len}`);
      assert.deepEqual(base64urlDecode(encoded), bytes, `len ${len}`);
    }
  });

  test('RFC 4648 vectors (url alphabet, no padding)', () => {
    const cases: Record<string, string> = {
      '': '',
      f: 'Zg',
      fo: 'Zm8',
      foo: 'Zm9v',
      foob: 'Zm9vYg',
      fooba: 'Zm9vYmE',
      foobar: 'Zm9vYmFy',
    };
    for (const [plain, encoded] of Object.entries(cases)) {
      assert.equal(base64urlEncode(utf8Encode(plain)), encoded);
    }
    assert.equal(base64urlEncode(new Uint8Array([0xfb, 0xff])), '-_8');
  });

  const invalid: Record<string, string> = {
    padding: 'Zg==',
    'standard alphabet +': 'a+b0',
    'standard alphabet /': 'a/b0',
    whitespace: 'Zm9 v',
    'length % 4 == 1': 'Zm9vY',
    'non-ASCII': 'Zm9é',
    'non-canonical trailing bits (2 chars)': 'Zh',
    'non-canonical trailing bits (3 chars)': 'Zm9',
  };
  for (const [label, text] of Object.entries(invalid)) {
    test(`rejects ${label}: ${JSON.stringify(text)}`, () => {
      assert.throws(() => base64urlDecode(text), EncodingError);
    });
  }
});

describe('utf8', () => {
  test('round-trips non-ASCII text', () => {
    const text = 'Отчёт 📄 – ñ';
    assert.equal(utf8Decode(utf8Encode(text)), text);
  });

  test('rejects malformed UTF-8 instead of substituting U+FFFD', () => {
    assert.throws(() => utf8Decode(new Uint8Array([0xc3, 0x28])), EncodingError);
  });
});

describe('bytes helpers', () => {
  test('concatBytes joins in order', () => {
    const out = concatBytes(new Uint8Array([1, 2]), new Uint8Array([]), new Uint8Array([3]));
    assert.deepEqual(out, new Uint8Array([1, 2, 3]));
  });

  test('hex round trip and validation', () => {
    assert.equal(bytesToHex(new Uint8Array([0, 15, 255])), '000fff');
    assert.deepEqual(hexToBytes('000FfF'), new Uint8Array([0, 15, 255]));
    assert.throws(() => hexToBytes('abc'), EncodingError);
    assert.throws(() => hexToBytes('zz'), EncodingError);
  });
});
