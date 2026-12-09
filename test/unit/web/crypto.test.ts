import assert from 'node:assert/strict';
import {
  createCipheriv,
  createDecipheriv,
  hkdfSync,
  randomBytes as nodeRandomBytes,
  pbkdf2Sync,
} from 'node:crypto';
import { before, describe, test } from 'node:test';
import {
  CHUNK_SIZE,
  DEFAULT_KDF_ITERATIONS,
  META_MAX_ENCODED_LENGTH,
  TAG_BYTES,
} from '../../../shared/contract.ts';
import {
  type Bytes,
  base64urlDecode,
  base64urlEncode,
  bytesToHex,
  concatBytes,
  hexToBytes,
  utf8Encode,
} from '../../../shared/encoding.ts';
import { chunkCount, cipherChunkSize } from '../../../shared/layout.ts';
import {
  CryptoError,
  type CryptoErrorCode,
  type DropKeys,
  decryptFileChunk,
  decryptMeta,
  deriveDropKeys,
  deriveFileKey,
  derivePasswordKeys,
  encryptBlobChunk,
  encryptChunk,
  encryptMeta,
  type FileMeta,
  fileMetaFrom,
  hkdfSha256,
  MAX_NAME_LENGTH,
  META_PADDED_SIZES,
  newFileSalt,
  type PasswordKeys,
  pbkdf2Sha256,
  type WebCryptoKey,
} from '../../../web/src/core/crypto.ts';
import { type CanonicalPassword, checkPassword } from '../../../web/src/core/password.ts';

/** Every chunk of `blob`, encrypted in order, as an upload sends them. */
async function* encryptBlob(
  fileKey: WebCryptoKey,
  blob: Blob,
): AsyncGenerator<{ readonly index: number; readonly data: Bytes }> {
  for (let index = 0; index < chunkCount(blob.size); index++) {
    yield { index, data: await encryptBlobChunk(fileKey, blob, index) };
  }
}

const SALT = hexToBytes('000102030405060708090a0b0c0d0e0f');
const FILE_SALT = hexToBytes('101112131415161718191a1b1c1d1e1f');
const OTHER_FILE_SALT = hexToBytes('202122232425262728292a2b2c2d2e2f');
const PARAMS = { iterations: DEFAULT_KDF_ITERATIONS, salt: SALT };
const DROP_SECRET = hexToBytes('303132333435363738393a3b3c3d3e3f404142434445464748494a4b4c4d4e4f');
const OTHER_DROP_SECRET = hexToBytes(
  '505152535455565758595a5b5c5d5e5f606162636465666768696a6b6c6d6e6f',
);

/**
 * Frozen format-v1 vectors, computed with node:crypto only (independently of web/src/core). The
 * drop secret joined v1 in place (review L9), while no deployment held drops worth keeping.
 */
const GOLDEN = {
  password: 'correct horse battery staple',
  lookupId: 'dTXXrJ6JqjgSAT2NnbrNEWvHonTnYo4IAjOngHOex6k',
  chunk0FinalHello: '74ae6f95de8fdb203cf9669943030c8df0600b4accd9efcadfde9734f782f1',
  chunk1NotFinalAbc: '795bd3c0fe8a8ef4d30abf63e8541ec7f38c71',
  meta: 'ICEiIyQlJicoKSor1Lz_xrvC8BFLih5LnQ1bQkcHvAbRJg2NLE_hTXDkUHYdS5Eudpis-_ePVZd2PMykYaJehShb5EdObf_CqI6GNpnJkJEN6PYI0zylaOXrJ7muD7fvK0KEpKn92MUnDrS88AueP4DVdPcFvns',
};

/**
 * The golden password is canonical as written, and pinned with the vectors. Since review L9 the
 * strength floor refuses it at entry (it's the best-known example passphrase), so it's cast here.
 */
const GOLDEN_PASSWORD = GOLDEN.password as CanonicalPassword;

function pw(text: string): CanonicalPassword {
  const result = checkPassword(text);
  assert.ok(result.ok);
  return result.password;
}

function random(length: number): Bytes {
  return new Uint8Array(nodeRandomBytes(length));
}

async function expectCryptoError(promise: Promise<unknown>, code: CryptoErrorCode): Promise<void> {
  await assert.rejects(promise, (err: unknown) => {
    assert.ok(err instanceof CryptoError, `expected CryptoError, got ${String(err)}`);
    assert.equal(err.code, code);
    return true;
  });
}

function flipByte(data: Bytes, index: number): Bytes {
  const copy = data.slice();
  copy[index] = (copy[index] as number) ^ 0x01;
  return copy;
}

// ─── Independent reference implementation (node:crypto / OpenSSL) ────────────

interface NodeKeys {
  readonly lookupId: string;
  readonly metaKey: Buffer;
  fileKey(fileSalt: Uint8Array): Buffer;
}

function nodeDeriveKeys(password: string, salt: Uint8Array, dropSecret: Uint8Array): NodeKeys {
  const master = pbkdf2Sync(
    Buffer.from(password, 'utf8'),
    salt,
    DEFAULT_KDF_ITERATIONS,
    32,
    'sha256',
  );
  const hkdf = (key: Uint8Array, s: Uint8Array, info: string) =>
    Buffer.from(hkdfSync('sha256', key, s, Buffer.from(info), 32));
  const dropMaster = hkdf(master, dropSecret, 'dead-drop/v1/drop');
  return {
    lookupId: hkdf(master, new Uint8Array(0), 'dead-drop/v1/lookup').toString('base64url'),
    metaKey: hkdf(dropMaster, new Uint8Array(0), 'dead-drop/v1/meta'),
    fileKey: (fileSalt) => hkdf(dropMaster, fileSalt, 'dead-drop/v1/file'),
  };
}

function nodeGcmEncrypt(
  key: Buffer,
  iv: Uint8Array,
  aad: Uint8Array,
  plaintext: Uint8Array,
): Buffer {
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(aad);
  return Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
}

function nodeGcmDecrypt(key: Buffer, iv: Uint8Array, aad: Uint8Array, data: Uint8Array): Buffer {
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAAD(aad);
  decipher.setAuthTag(data.subarray(data.length - TAG_BYTES));
  return Buffer.concat([
    decipher.update(data.subarray(0, data.length - TAG_BYTES)),
    decipher.final(),
  ]);
}

function chunkIv(index: number): Bytes {
  const iv = new Uint8Array(12);
  new DataView(iv.buffer).setUint32(8, index);
  return iv;
}

const chunkAad = (isFinal: boolean) =>
  concatBytes(utf8Encode('dd1'), new Uint8Array([isFinal ? 1 : 0]));
const metaAad = (fileSalt: Uint8Array) => concatBytes(utf8Encode('dd1-meta'), fileSalt);

// ─── Tests ───────────────────────────────────────────────────────────────────

describe('RFC test vectors for the WebCrypto primitives', () => {
  test('PBKDF2-HMAC-SHA256 (RFC 7914 §11)', async () => {
    const v1 = await pbkdf2Sha256(utf8Encode('passwd'), utf8Encode('salt'), 1, 64);
    assert.equal(
      bytesToHex(v1),
      '55ac046e56e3089fec1691c22544b605f94185216dde0465e68b9d57c20dacbc49ca9cccf179b645991664b39d77ef317c71b845b1e30bd509112041d3a19783',
    );
    const v2 = await pbkdf2Sha256(utf8Encode('Password'), utf8Encode('NaCl'), 80_000, 64);
    assert.equal(
      bytesToHex(v2),
      '4ddcd8f60b98be21830cee5ef22701f9641a4418d04c0414aeff08876b34ab56a1d425a1225833549adb841b51c9b3176a272bdebba1d078478f62b397f33c8d',
    );
  });

  test('HKDF-SHA256 (RFC 5869 A.1 and A.3)', async () => {
    const ikm = new Uint8Array(22).fill(0x0b);
    const a1 = await hkdfSha256(
      ikm,
      hexToBytes('000102030405060708090a0b0c'),
      hexToBytes('f0f1f2f3f4f5f6f7f8f9'),
      42,
    );
    assert.equal(
      bytesToHex(a1),
      '3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865',
    );
    const a3 = await hkdfSha256(ikm, new Uint8Array(0), new Uint8Array(0), 42);
    assert.equal(
      bytesToHex(a3),
      '8da4e775a563c18f715f802a063c5a31b8a11f5c5ee1879ec3454e5f3c738d2d9d201395faa4b61a96c8',
    );
  });
});

describe('format v1', () => {
  let base: PasswordKeys;
  let keys: DropKeys;
  let fileKey: WebCryptoKey;

  before(async () => {
    base = await derivePasswordKeys(GOLDEN_PASSWORD, PARAMS);
    keys = await deriveDropKeys(base, DROP_SECRET);
    fileKey = await deriveFileKey(keys, FILE_SALT);
  });

  describe('golden vectors (any change here breaks every existing drop)', () => {
    test('lookupId', () => {
      assert.equal(base.lookupId, GOLDEN.lookupId);
      assert.equal(keys.lookupId, GOLDEN.lookupId);
    });

    test('chunk ciphertexts', async () => {
      const c0 = await encryptChunk(fileKey, 0, true, utf8Encode('hello dead drop'));
      assert.equal(bytesToHex(c0), GOLDEN.chunk0FinalHello);
      const c1 = await encryptChunk(fileKey, 1, false, utf8Encode('abc'));
      assert.equal(bytesToHex(c1), GOLDEN.chunk1NotFinalAbc);
    });

    test('meta blob', async () => {
      assert.deepEqual(await decryptMeta(keys, FILE_SALT, GOLDEN.meta), {
        v: 1,
        name: 'report.pdf',
        type: 'application/pdf',
        size: 15,
        lastModified: 1_700_000_000_000,
      });
    });
  });

  test('keys are non-extractable', () => {
    assert.equal(base.master.extractable, false);
    assert.equal(keys.metaKey.extractable, false);
    assert.equal(keys.hkdfBase.extractable, false);
    assert.equal(fileKey.extractable, false);
  });

  describe('chunked encryption round trips', () => {
    const sizes = [0, 1, CHUNK_SIZE - 1, CHUNK_SIZE, CHUNK_SIZE + 1, 2 * CHUNK_SIZE + 123];
    for (const size of sizes) {
      test(`${size} bytes`, async () => {
        const plaintext = random(size);
        const blob = new Blob([plaintext]);
        const chunks: Bytes[] = [];
        for await (const { index, data } of encryptBlob(fileKey, blob)) {
          assert.equal(index, chunks.length);
          assert.equal(data.length, cipherChunkSize(size, index));
          chunks.push(data);
        }
        assert.equal(chunks.length, chunkCount(size));
        const parts: Bytes[] = [];
        for (const [index, data] of chunks.entries()) {
          parts.push(await decryptFileChunk(fileKey, size, index, data));
        }
        assert.ok(Buffer.from(concatBytes(...parts)).equals(Buffer.from(plaintext)));
      });
    }
  });

  describe('tampering is detected', () => {
    const size = 2 * CHUNK_SIZE + 123; // chunks: full, full, 123 bytes (final)
    let chunks: Bytes[];

    before(async () => {
      chunks = [];
      for await (const { data } of encryptBlob(fileKey, new Blob([random(size)])))
        chunks.push(data);
    });

    const chunk = (i: number): Bytes => chunks[i] as Bytes;

    test('a flipped ciphertext byte', async () => {
      await expectCryptoError(
        decryptFileChunk(fileKey, size, 1, flipByte(chunk(1), 1000)),
        'DECRYPT_FAILED',
      );
    });

    test('a flipped tag byte', async () => {
      const c = chunk(2);
      await expectCryptoError(
        decryptFileChunk(fileKey, size, 2, flipByte(c, c.length - 1)),
        'DECRYPT_FAILED',
      );
    });

    test('swapped chunks', async () => {
      await expectCryptoError(decryptFileChunk(fileKey, size, 0, chunk(1)), 'DECRYPT_FAILED');
      await expectCryptoError(decryptFileChunk(fileKey, size, 1, chunk(0)), 'DECRYPT_FAILED');
    });

    test('truncation: the server claims fewer chunks (missing final)', async () => {
      // Declared as 2 full chunks: chunk 1 must now be "final", but was encrypted as not final.
      await expectCryptoError(
        decryptFileChunk(fileKey, 2 * CHUNK_SIZE, 1, chunk(1)),
        'DECRYPT_FAILED',
      );
    });

    test('extension: the server claims more data', async () => {
      // The real final chunk is 123 bytes; a larger declared size expects a full chunk there.
      await expectCryptoError(
        decryptFileChunk(fileKey, 3 * CHUNK_SIZE + 5, 2, chunk(2)),
        'BAD_LENGTH',
      );
    });

    test('a final chunk relabelled as non-final', async () => {
      const exact = 2 * CHUNK_SIZE;
      const encrypted: Bytes[] = [];
      for await (const { data } of encryptBlob(fileKey, new Blob([random(exact)])))
        encrypted.push(data);
      await expectCryptoError(
        decryptFileChunk(fileKey, 3 * CHUNK_SIZE, 1, encrypted[1] as Bytes),
        'DECRYPT_FAILED',
      );
    });

    test('a wrong length or index is rejected before decryption', async () => {
      await expectCryptoError(
        decryptFileChunk(fileKey, size, 2, chunk(2).subarray(1)),
        'BAD_LENGTH',
      );
      await expectCryptoError(decryptFileChunk(fileKey, size, 3, chunk(2)), 'BAD_PARAMS');
    });

    test('a different file key (other file salt)', async () => {
      const otherKey = await deriveFileKey(keys, OTHER_FILE_SALT);
      await expectCryptoError(decryptFileChunk(otherKey, size, 0, chunk(0)), 'DECRYPT_FAILED');
    });

    test('a wrong password', async () => {
      const other = await derivePasswordKeys(pw('a different passphrase'), PARAMS);
      const wrong = await deriveDropKeys(other, DROP_SECRET);
      assert.notEqual(wrong.lookupId, keys.lookupId);
      const wrongFileKey = await deriveFileKey(wrong, FILE_SALT);
      await expectCryptoError(decryptFileChunk(wrongFileKey, size, 0, chunk(0)), 'DECRYPT_FAILED');
      await expectCryptoError(decryptMeta(wrong, FILE_SALT, GOLDEN.meta), 'DECRYPT_FAILED');
    });

    test('the right password with a wrong drop secret (review L9)', async () => {
      const wrong = await deriveDropKeys(base, OTHER_DROP_SECRET);
      assert.equal(wrong.lookupId, keys.lookupId);
      const wrongFileKey = await deriveFileKey(wrong, FILE_SALT);
      await expectCryptoError(decryptFileChunk(wrongFileKey, size, 0, chunk(0)), 'DECRYPT_FAILED');
      await expectCryptoError(decryptMeta(wrong, FILE_SALT, GOLDEN.meta), 'DECRYPT_FAILED');
    });
  });

  describe('metadata', () => {
    const meta: FileMeta = {
      v: 1,
      name: 'Отчёт за 2026 📄.pdf',
      type: 'application/pdf',
      size: 12_345,
      lastModified: 1_765_000_000_000,
    };

    test('round trip with a fresh IV each time', async () => {
      const a = await encryptMeta(keys, FILE_SALT, meta);
      const b = await encryptMeta(keys, FILE_SALT, meta);
      assert.notEqual(a, b);
      assert.deepEqual(await decryptMeta(keys, FILE_SALT, a), meta);
      assert.deepEqual(await decryptMeta(keys, FILE_SALT, b), meta);
    });

    test('meta swapped onto another file fails (AAD binds the file salt)', async () => {
      const encoded = await encryptMeta(keys, FILE_SALT, meta);
      await expectCryptoError(decryptMeta(keys, OTHER_FILE_SALT, encoded), 'DECRYPT_FAILED');
    });

    test('tampered or malformed blobs are rejected', async () => {
      const encoded = await encryptMeta(keys, FILE_SALT, meta);
      const blob = base64urlDecode(encoded);
      const tampered = base64urlEncode(flipByte(blob, 20));
      await expectCryptoError(decryptMeta(keys, FILE_SALT, tampered), 'DECRYPT_FAILED');
      await expectCryptoError(decryptMeta(keys, FILE_SALT, 'not base64!'), 'BAD_META');
      await expectCryptoError(decryptMeta(keys, FILE_SALT, 'AAAA'), 'BAD_META');
      await expectCryptoError(
        decryptMeta(keys, FILE_SALT, 'A'.repeat(META_MAX_ENCODED_LENGTH + 4)),
        'BAD_META',
      );
    });

    test('fileMetaFrom normalises and truncates; the worst case still fits', async () => {
      const longName = `${'😀'.repeat(300)}.txt`;
      const built = fileMetaFrom({ name: longName, type: 'x'.repeat(500), size: 1 });
      assert.equal([...built.name].length, MAX_NAME_LENGTH);
      assert.equal(built.type.length, 127);
      assert.equal(fileMetaFrom({ ...meta, name: 'Café.txt' }).name, 'Café.txt');

      // The longest JSON: every character escaped as \uXXXX (a control character, a lone surrogate).
      const escaped = fileMetaFrom({
        name: String.fromCodePoint(1).repeat(300),
        type: '\ud800'.repeat(200),
        size: Number.MAX_SAFE_INTEGER,
      });
      const encoded = await encryptMeta(keys, FILE_SALT, escaped);
      assert.equal(encoded.length, META_MAX_ENCODED_LENGTH, 'padded to the largest size');
      assert.deepEqual(await decryptMeta(keys, FILE_SALT, encoded), escaped);
    });

    test('a file’s own date is not kept (review I1)', () => {
      const built = fileMetaFrom(new File([], 'a.txt', { lastModified: 1_765_000_000_000 }));
      assert.equal(built.lastModified, 0);
    });

    test('the meta is padded, so its length shows only a size class (review I1)', async () => {
      // iv ‖ ciphertext ‖ tag, base64url without padding.
      const encodedLength = (plaintext: number) => Math.ceil(((12 + plaintext + 16) * 4) / 3);
      const lengthFor = async (name: string) =>
        (await encryptMeta(keys, FILE_SALT, { ...meta, name, type: '' })).length;
      // {"v":1,"name":"…","type":"","size":12345,"lastModified":1765000000000}
      const overhead = JSON.stringify({ ...meta, name: '', type: '' }).length;

      for (const name of ['a', 'x'.repeat(200), 'y'.repeat(512 - overhead)]) {
        assert.equal(await lengthFor(name), encodedLength(512), `${name.length} characters`);
      }
      assert.equal(await lengthFor('z'.repeat(513 - overhead)), encodedLength(1024));
      assert.equal(await lengthFor('é'.repeat(300)), encodedLength(1024), '600 bytes of name');
      assert.equal(await lengthFor('ü'.repeat(600)), encodedLength(2048));
      assert.deepEqual(META_PADDED_SIZES, [512, 1024, 2048, 3044]);
      assert.equal(encodedLength(3044), META_MAX_ENCODED_LENGTH);
    });
  });

  describe('parameter validation', () => {
    test('weak or malformed KDF parameters are refused', async () => {
      const password = GOLDEN_PASSWORD;
      await expectCryptoError(
        derivePasswordKeys(password, { iterations: 99_999, salt: SALT }),
        'BAD_PARAMS',
      );
      await expectCryptoError(
        derivePasswordKeys(password, { iterations: 600_000.5, salt: SALT }),
        'BAD_PARAMS',
      );
      await expectCryptoError(
        derivePasswordKeys(password, { iterations: 600_000, salt: SALT.subarray(1) }),
        'BAD_PARAMS',
      );
    });

    test('a drop secret of the wrong length is refused', async () => {
      await expectCryptoError(deriveDropKeys(base, DROP_SECRET.subarray(1)), 'BAD_PARAMS');
      await expectCryptoError(
        deriveDropKeys(base, concatBytes(DROP_SECRET, new Uint8Array(1))),
        'BAD_PARAMS',
      );
      await expectCryptoError(deriveDropKeys(base, new Uint8Array(0)), 'BAD_PARAMS');
    });

    test('bad file salts, chunk indexes and oversized chunks are refused', async () => {
      await expectCryptoError(deriveFileKey(keys, FILE_SALT.subarray(1)), 'BAD_PARAMS');
      await expectCryptoError(encryptChunk(fileKey, -1, true, new Uint8Array(1)), 'BAD_PARAMS');
      await expectCryptoError(
        encryptChunk(fileKey, 2 ** 32, true, new Uint8Array(1)),
        'BAD_PARAMS',
      );
      await expectCryptoError(
        encryptChunk(fileKey, 0, true, new Uint8Array(CHUNK_SIZE + 1)),
        'BAD_PARAMS',
      );
      await expectCryptoError(
        encryptMeta(keys, FILE_SALT.subarray(1), fileMetaFrom(new File([], 'x'))),
        'BAD_PARAMS',
      );
    });

    test('file salts are random and the right length', () => {
      const a = newFileSalt();
      assert.equal(a.length, 16);
      assert.notDeepEqual(a, newFileSalt());
    });
  });
});

describe('cross-check against an independent node:crypto implementation', () => {
  const password = 'Ünïcödé pässwörd 🔐 with spaces';
  const salt = random(16);
  const fileSalt = random(16);
  const dropSecret = random(32);
  let ours: DropKeys;
  let theirs: NodeKeys;

  before(async () => {
    const base = await derivePasswordKeys(pw(password), {
      iterations: DEFAULT_KDF_ITERATIONS,
      salt,
    });
    ours = await deriveDropKeys(base, dropSecret);
    theirs = nodeDeriveKeys(password.normalize('NFC'), salt, dropSecret);
  });

  test('lookupId', () => {
    assert.equal(ours.lookupId, theirs.lookupId);
    assert.notEqual(ours.lookupId, GOLDEN.lookupId);
  });

  test('chunk ciphertext (nonce = u96be(index), aad = "dd1" ‖ final flag)', async () => {
    const fileKey = await deriveFileKey(ours, fileSalt);
    for (const [index, isFinal] of [
      [0, false],
      [7, true],
      [0xffff_ffff, false],
    ] as const) {
      const plaintext = random(1000 + (index % 100));
      const mine = await encryptChunk(fileKey, index, isFinal, plaintext);
      const expected = nodeGcmEncrypt(
        theirs.fileKey(fileSalt),
        chunkIv(index),
        chunkAad(isFinal),
        plaintext,
      );
      assert.equal(bytesToHex(mine), expected.toString('hex'), `index ${index}`);
    }
  });

  test('meta encrypted here decrypts there, and vice versa', async () => {
    const meta = fileMetaFrom({ name: 'a.txt', type: 'text/plain', size: 3 });
    const encoded = base64urlDecode(await encryptMeta(ours, fileSalt, meta));
    const json = nodeGcmDecrypt(
      theirs.metaKey,
      encoded.subarray(0, 12),
      metaAad(fileSalt),
      encoded.subarray(12),
    ).toString('utf8');
    // Padded with spaces, which any JSON reader skips (review I1).
    assert.equal(json.length, 512);
    assert.equal(json.trimEnd(), JSON.stringify(meta));
    assert.deepEqual(JSON.parse(json), meta);

    const iv = random(12);
    const foreign = concatBytes(
      iv,
      nodeGcmEncrypt(theirs.metaKey, iv, metaAad(fileSalt), utf8Encode(JSON.stringify(meta))),
    );
    assert.deepEqual(await decryptMeta(ours, fileSalt, base64urlEncode(foreign)), meta);
  });

  test('authentic but malformed metadata is rejected as BAD_META', async () => {
    const seal = (plaintext: Uint8Array): string => {
      const iv = random(12);
      return base64urlEncode(
        concatBytes(iv, nodeGcmEncrypt(theirs.metaKey, iv, metaAad(fileSalt), plaintext)),
      );
    };
    for (const bad of [
      utf8Encode('not json'),
      utf8Encode(JSON.stringify({ v: 2, name: 'a', type: '', size: 1, lastModified: 0 })),
      utf8Encode(JSON.stringify({ v: 1, name: 5, type: '', size: 1, lastModified: 0 })),
      utf8Encode(JSON.stringify({ v: 1, name: 'a', type: '', size: -1, lastModified: 0 })),
      utf8Encode(JSON.stringify(null)),
      new Uint8Array([0xc3, 0x28]),
    ]) {
      await expectCryptoError(decryptMeta(ours, fileSalt, seal(bad)), 'BAD_META');
    }
  });
});
