/**
 * End-to-end encryption, format v1 (implementation_plan.md §3). WebCrypto only.
 *
 *   master     = PBKDF2-SHA256(canonical password, deployment salt, iterations, 256 bit)
 *   lookupId   = HKDF(master, salt ∅, "dead-drop/v1/lookup")          → sent to the server
 *   dropSecret = HMAC(server's subkey, lookupId), 32 bytes             ← sent back with the session
 *   dropMaster = HKDF(master, salt dropSecret, "dead-drop/v1/drop")
 *   metaKey    = HKDF(dropMaster, salt ∅, "dead-drop/v1/meta")         → AES-256-GCM
 *   fileKey    = HKDF(dropMaster, salt fileSalt, "dead-drop/v1/file")  → AES-256-GCM, one per file
 *   chunk i    = AES-GCM(fileKey, iv = u96be(i), aad = "dd1" ‖ u8(isFinal))
 *   meta       = iv ‖ AES-GCM(metaKey, iv, aad = "dd1-meta" ‖ fileSalt, JSON)
 *
 * The drop secret is the server's part (review L9): without the instance secret, a copy of the
 * stored drops can't tell a right password guess from a wrong one. All keys are non-extractable
 * CryptoKeys; the raw master secrets are wiped after import.
 */
import {
  CHUNK_AAD_PREFIX,
  CHUNK_SIZE,
  DROP_SECRET_BYTES,
  FILE_SALT_BYTES,
  HKDF_INFO,
  KDF_SALT_BYTES,
  LOOKUP_ID_BYTES,
  MAX_KDF_ITERATIONS,
  META_AAD_PREFIX,
  META_IV_BYTES,
  META_MAX_ENCODED_LENGTH,
  MIN_KDF_ITERATIONS,
  TAG_BYTES,
} from '../../../shared/contract.ts';
import {
  type Bytes,
  base64urlDecode,
  base64urlEncode,
  concatBytes,
  utf8Decode,
  utf8Encode,
} from '../../../shared/encoding.ts';
import { cipherChunkSize, isFinalChunk, plainChunkRange } from '../../../shared/layout.ts';
import type { CanonicalPassword } from './password.ts';

export type CryptoErrorCode = 'BAD_PARAMS' | 'BAD_LENGTH' | 'BAD_META' | 'DECRYPT_FAILED';

export class CryptoError extends Error {
  override readonly name = 'CryptoError';
  readonly code: CryptoErrorCode;

  constructor(code: CryptoErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

type Subtle = typeof globalThis.crypto.subtle;
/** WebCrypto key type, spelled so it resolves under both the DOM lib and @types/node. */
export type WebCryptoKey = Awaited<ReturnType<Subtle['importKey']>>;

const subtle = (): Subtle => globalThis.crypto.subtle;
const EMPTY: Bytes = new Uint8Array(0);
const AES_GCM_256 = { name: 'AES-GCM', length: 256 } as const;

export function randomBytes(length: number): Bytes {
  return crypto.getRandomValues(new Uint8Array(length));
}

// ─── Primitives (exported for RFC test vectors) ───────────────────────────────

export async function pbkdf2Sha256(
  password: Bytes,
  salt: Bytes,
  iterations: number,
  length: number,
): Promise<Bytes> {
  const key = await subtle().importKey('raw', password, 'PBKDF2', false, ['deriveBits']);
  const bits = await subtle().deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations },
    key,
    length * 8,
  );
  return new Uint8Array(bits);
}

export async function hkdfSha256(
  ikm: Bytes,
  salt: Bytes,
  info: Bytes,
  length: number,
): Promise<Bytes> {
  const key = await subtle().importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  const bits = await subtle().deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt, info },
    key,
    length * 8,
  );
  return new Uint8Array(bits);
}

function hkdfParams(salt: Bytes, info: string) {
  return { name: 'HKDF', hash: 'SHA-256', salt, info: utf8Encode(info) } as const;
}

// ─── Drop keys ────────────────────────────────────────────────────────────────

export interface KdfParams {
  readonly iterations: number;
  /** Deployment salt, KDF_SALT_BYTES long (from GET /api/v1/config). */
  readonly salt: Bytes;
}

export interface PasswordKeys {
  /** base64url; the only value derived from the password that ever leaves the browser. */
  readonly lookupId: string;
  /** The PBKDF2 output as an HKDF key (non-extractable), for `deriveDropKeys`. */
  readonly master: WebCryptoKey;
}

/** The slow half: PBKDF2, then the lookup ID that opens a session. */
export async function derivePasswordKeys(
  password: CanonicalPassword,
  params: KdfParams,
): Promise<PasswordKeys> {
  const { iterations, salt } = params;
  if (
    !Number.isInteger(iterations) ||
    iterations < MIN_KDF_ITERATIONS ||
    iterations > MAX_KDF_ITERATIONS
  ) {
    throw new CryptoError('BAD_PARAMS', `KDF iterations out of range: ${iterations}`);
  }
  if (salt.length !== KDF_SALT_BYTES) {
    throw new CryptoError('BAD_PARAMS', `KDF salt must be ${KDF_SALT_BYTES} bytes`);
  }
  const bits = await pbkdf2Sha256(utf8Encode(password), salt, iterations, 32);
  try {
    const master = await subtle().importKey('raw', bits, 'HKDF', false, ['deriveBits']);
    const lookup = await subtle().deriveBits(
      hkdfParams(EMPTY, HKDF_INFO.lookup),
      master,
      LOOKUP_ID_BYTES * 8,
    );
    return { lookupId: base64urlEncode(new Uint8Array(lookup)), master };
  } finally {
    bits.fill(0);
  }
}

export interface DropKeys {
  /** base64url; the only value derived from the password that ever leaves the browser. */
  readonly lookupId: string;
  readonly metaKey: WebCryptoKey;
  /** HKDF base key (the drop master, non-extractable) for per-file keys. */
  readonly hkdfBase: WebCryptoKey;
}

/** The drop's keys, from the password's master and the drop secret the session brought. */
export async function deriveDropKeys(password: PasswordKeys, dropSecret: Bytes): Promise<DropKeys> {
  if (dropSecret.length !== DROP_SECRET_BYTES) {
    throw new CryptoError('BAD_PARAMS', `drop secret must be ${DROP_SECRET_BYTES} bytes`);
  }
  const bits = new Uint8Array(
    await subtle().deriveBits(hkdfParams(dropSecret, HKDF_INFO.drop), password.master, 256),
  );
  try {
    const hkdfBase = await subtle().importKey('raw', bits, 'HKDF', false, [
      'deriveBits',
      'deriveKey',
    ]);
    const metaKey = await subtle().deriveKey(
      hkdfParams(EMPTY, HKDF_INFO.meta),
      hkdfBase,
      AES_GCM_256,
      false,
      ['encrypt', 'decrypt'],
    );
    return { lookupId: password.lookupId, metaKey, hkdfBase };
  } finally {
    bits.fill(0);
  }
}

export function newFileSalt(): Bytes {
  return randomBytes(FILE_SALT_BYTES);
}

export async function deriveFileKey(keys: DropKeys, fileSalt: Bytes): Promise<WebCryptoKey> {
  if (fileSalt.length !== FILE_SALT_BYTES) {
    throw new CryptoError('BAD_PARAMS', `file salt must be ${FILE_SALT_BYTES} bytes`);
  }
  return subtle().deriveKey(
    hkdfParams(fileSalt, HKDF_INFO.file),
    keys.hkdfBase,
    AES_GCM_256,
    false,
    ['encrypt', 'decrypt'],
  );
}

// ─── Chunks ───────────────────────────────────────────────────────────────────

const AAD_NOT_FINAL = concatBytes(utf8Encode(CHUNK_AAD_PREFIX), new Uint8Array([0]));
const AAD_FINAL = concatBytes(utf8Encode(CHUNK_AAD_PREFIX), new Uint8Array([1]));

function chunkIv(index: number): Bytes {
  if (!Number.isInteger(index) || index < 0 || index > 0xffff_ffff) {
    throw new CryptoError('BAD_PARAMS', `chunk index out of range: ${index}`);
  }
  const iv = new Uint8Array(12);
  new DataView(iv.buffer).setUint32(8, index);
  return iv;
}

export async function encryptChunk(
  fileKey: WebCryptoKey,
  index: number,
  isFinal: boolean,
  plaintext: Bytes,
): Promise<Bytes> {
  if (plaintext.length > CHUNK_SIZE) {
    throw new CryptoError('BAD_PARAMS', 'chunk larger than CHUNK_SIZE');
  }
  const params = {
    name: 'AES-GCM',
    iv: chunkIv(index),
    additionalData: isFinal ? AAD_FINAL : AAD_NOT_FINAL,
  };
  return new Uint8Array(await subtle().encrypt(params, fileKey, plaintext));
}

export async function decryptChunk(
  fileKey: WebCryptoKey,
  index: number,
  isFinal: boolean,
  ciphertext: Bytes,
): Promise<Bytes> {
  const params = {
    name: 'AES-GCM',
    iv: chunkIv(index),
    additionalData: isFinal ? AAD_FINAL : AAD_NOT_FINAL,
  };
  try {
    return new Uint8Array(await subtle().decrypt(params, fileKey, ciphertext));
  } catch {
    throw new CryptoError('DECRYPT_FAILED', `chunk ${index} failed authentication`);
  }
}

/** Reads plaintext chunk `index` of `blob` and encrypts it with the layout's final flag. */
export async function encryptBlobChunk(
  fileKey: WebCryptoKey,
  blob: Blob,
  index: number,
): Promise<Bytes> {
  const [start, end] = plainChunkRange(blob.size, index);
  const plaintext = new Uint8Array(await blob.slice(start, end).arrayBuffer());
  return encryptChunk(fileKey, index, isFinalChunk(blob.size, index), plaintext);
}

/**
 * Decrypts chunk `index` of a file whose declared plaintext size is `size`. The expected length
 * and the final flag both come from the layout, so a server that truncates, extends, reorders or
 * resizes the file makes decryption fail.
 */
export async function decryptFileChunk(
  fileKey: WebCryptoKey,
  size: number,
  index: number,
  ciphertext: Bytes,
): Promise<Bytes> {
  let expected: number;
  let isFinal: boolean;
  try {
    expected = cipherChunkSize(size, index);
    isFinal = isFinalChunk(size, index);
  } catch (err) {
    throw new CryptoError('BAD_PARAMS', err instanceof Error ? err.message : 'bad layout');
  }
  if (ciphertext.length !== expected) {
    throw new CryptoError(
      'BAD_LENGTH',
      `chunk ${index} is ${ciphertext.length} bytes, expected ${expected}`,
    );
  }
  return decryptChunk(fileKey, index, isFinal, ciphertext);
}

// ─── Metadata ─────────────────────────────────────────────────────────────────

export const MAX_NAME_LENGTH = 255;
export const MAX_TYPE_LENGTH = 127;

export interface FileMeta {
  readonly v: 1;
  readonly name: string;
  readonly type: string;
  readonly size: number;
  /** Always 0 from this client (review I1); format v1 readers still require the field. */
  readonly lastModified: number;
}

/** The most meta JSON that fits in META_MAX_ENCODED_LENGTH once encrypted: 3044 bytes. */
const META_MAX_PLAINTEXT_BYTES =
  Math.floor((META_MAX_ENCODED_LENGTH * 3) / 4) - META_IV_BYTES - TAG_BYTES;

/**
 * The sizes the meta JSON is padded to with trailing spaces, which `JSON.parse` ignores (so every
 * format v1 reader, older ones included, reads it as before). Its length then tells the server only
 * which of these a name and type fit in, not their length to the byte (review I1). The worst case
 * (255 characters escaped as `\uXXXX`, and a type of 127) needs about 2.4 KB.
 */
export const META_PADDED_SIZES = [512, 1024, 2048, META_MAX_PLAINTEXT_BYTES] as const;

function truncateCodePoints(text: string, max: number): string {
  const points = [...text];
  return points.length > max ? points.slice(0, max).join('') : text;
}

/** Builds normalised metadata from a File (or anything shaped like one); its date isn't kept. */
export function fileMetaFrom(file: {
  readonly name: string;
  readonly type: string;
  readonly size: number;
}): FileMeta {
  return {
    v: 1,
    name: truncateCodePoints(file.name.normalize('NFC'), MAX_NAME_LENGTH),
    type: truncateCodePoints(file.type, MAX_TYPE_LENGTH),
    size: file.size,
    // Nothing shows the file's own time, and every password holder would learn it.
    lastModified: 0,
  };
}

/** The meta JSON, padded with spaces to the smallest of META_PADDED_SIZES that holds it. */
function paddedMeta(json: string): Bytes {
  const bytes = utf8Encode(json);
  const size = META_PADDED_SIZES.find((s) => s >= bytes.length);
  if (size === undefined) throw new CryptoError('BAD_PARAMS', 'metadata too large');
  const padded = new Uint8Array(size).fill(0x20);
  padded.set(bytes);
  return padded;
}

function metaAad(fileSalt: Bytes): Bytes {
  return concatBytes(utf8Encode(META_AAD_PREFIX), fileSalt);
}

export async function encryptMeta(
  keys: DropKeys,
  fileSalt: Bytes,
  meta: FileMeta,
): Promise<string> {
  if (fileSalt.length !== FILE_SALT_BYTES) {
    throw new CryptoError('BAD_PARAMS', `file salt must be ${FILE_SALT_BYTES} bytes`);
  }
  const json = JSON.stringify({
    v: meta.v,
    name: meta.name,
    type: meta.type,
    size: meta.size,
    lastModified: meta.lastModified,
  });
  const iv = randomBytes(META_IV_BYTES);
  const ciphertext = await subtle().encrypt(
    { name: 'AES-GCM', iv, additionalData: metaAad(fileSalt) },
    keys.metaKey,
    paddedMeta(json),
  );
  const encoded = base64urlEncode(concatBytes(iv, new Uint8Array(ciphertext)));
  if (encoded.length > META_MAX_ENCODED_LENGTH) {
    throw new CryptoError('BAD_PARAMS', 'metadata too large');
  }
  return encoded;
}

function parseMeta(json: string): FileMeta {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    throw new CryptoError('BAD_META', 'metadata is not JSON');
  }
  if (
    typeof value === 'object' &&
    value !== null &&
    'v' in value &&
    value.v === 1 &&
    'name' in value &&
    typeof value.name === 'string' &&
    'type' in value &&
    typeof value.type === 'string' &&
    'size' in value &&
    typeof value.size === 'number' &&
    Number.isSafeInteger(value.size) &&
    value.size >= 0 &&
    'lastModified' in value &&
    typeof value.lastModified === 'number' &&
    Number.isFinite(value.lastModified)
  ) {
    return {
      v: 1,
      name: value.name,
      type: value.type,
      size: value.size,
      lastModified: value.lastModified,
    };
  }
  throw new CryptoError('BAD_META', 'metadata has an unexpected shape');
}

export async function decryptMeta(
  keys: DropKeys,
  fileSalt: Bytes,
  encoded: string,
): Promise<FileMeta> {
  if (encoded.length > META_MAX_ENCODED_LENGTH)
    throw new CryptoError('BAD_META', 'metadata too large');
  let blob: Bytes;
  try {
    blob = base64urlDecode(encoded);
  } catch {
    throw new CryptoError('BAD_META', 'metadata is not base64url');
  }
  if (blob.length < META_IV_BYTES + TAG_BYTES)
    throw new CryptoError('BAD_META', 'metadata too short');
  let plaintext: ArrayBuffer;
  try {
    plaintext = await subtle().decrypt(
      { name: 'AES-GCM', iv: blob.subarray(0, META_IV_BYTES), additionalData: metaAad(fileSalt) },
      keys.metaKey,
      blob.subarray(META_IV_BYTES),
    );
  } catch {
    throw new CryptoError('DECRYPT_FAILED', 'metadata failed authentication');
  }
  try {
    return parseMeta(utf8Decode(new Uint8Array(plaintext)));
  } catch (err) {
    if (err instanceof CryptoError) throw err;
    throw new CryptoError('BAD_META', 'metadata is not UTF-8');
  }
}
