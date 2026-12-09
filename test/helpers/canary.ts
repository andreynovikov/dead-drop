/**
 * Scanning for leaked secrets (the plaintext canary, test/integration/canary.test.ts and
 * e2e/canary.spec.ts): every encoding a marker might be stored or logged in, and every secret of a
 * drop, derived with node:crypto alone (independently of web/src/core).
 */
import { createDecipheriv, createHmac, hkdfSync, pbkdf2Sync } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { HKDF_INFO, type PublicConfig, TAG_BYTES } from '../../shared/contract.ts';
import { base64urlDecode } from '../../shared/encoding.ts';

/** A drop's secrets as format v1 derives them (implementation_plan.md §3). */
export interface NodeDropSecrets {
  readonly master: Buffer;
  readonly lookupId: Buffer;
  /** The server's part: HMAC of the lookup ID under a subkey of the instance secret (review L9). */
  readonly dropSecret: Buffer;
  readonly dropMaster: Buffer;
  readonly metaKey: Buffer;
  fileKey(fileSalt: Uint8Array): Buffer;
}

/** The instance secret, read from `instance.json` in `dataDir`. */
export async function readServerSecret(dataDir: string): Promise<Buffer> {
  const instance: unknown = JSON.parse(await readFile(join(dataDir, 'instance.json'), 'utf8'));
  if (
    typeof instance !== 'object' ||
    instance === null ||
    !('serverSecret' in instance) ||
    typeof instance.serverSecret !== 'string'
  ) {
    throw new Error('instance.json has no serverSecret');
  }
  return Buffer.from(base64urlDecode(instance.serverSecret));
}

const EMPTY = new Uint8Array(0);
const hkdf = (key: Uint8Array, salt: Uint8Array, info: string): Buffer =>
  Buffer.from(hkdfSync('sha256', key, salt, Buffer.from(info), 32));
const hmac = (key: Uint8Array, data: Uint8Array | string): Buffer =>
  createHmac('sha256', key).update(data).digest();

export function nodeDropSecrets(
  password: string,
  kdf: PublicConfig['kdf'],
  serverSecret: Uint8Array,
): NodeDropSecrets {
  const master = pbkdf2Sync(
    Buffer.from(password, 'utf8'),
    base64urlDecode(kdf.salt),
    kdf.iterations,
    32,
    'sha256',
  );
  const lookupId = hkdf(master, EMPTY, HKDF_INFO.lookup);
  const dropSecret = hmac(hmac(serverSecret, 'dead-drop/v1/drop-secret'), lookupId);
  const dropMaster = hkdf(master, dropSecret, HKDF_INFO.drop);
  return {
    master,
    lookupId,
    dropSecret,
    dropMaster,
    metaKey: hkdf(dropMaster, EMPTY, HKDF_INFO.meta),
    fileKey: (fileSalt) => hkdf(dropMaster, fileSalt, HKDF_INFO.file),
  };
}

/**
 * The meta JSON of a stored record, opened with `metaKey` (AES-256-GCM, aad "dd1-meta" ‖ fileSalt);
 * null when it fails authentication, as with any key but the drop's own.
 */
export function openMeta(metaKey: Uint8Array, fileSalt: string, meta: string): string | null {
  const blob = base64urlDecode(meta);
  const decipher = createDecipheriv('aes-256-gcm', metaKey, blob.subarray(0, 12));
  decipher.setAAD(Buffer.concat([Buffer.from('dd1-meta'), base64urlDecode(fileSalt)]));
  decipher.setAuthTag(blob.subarray(blob.length - TAG_BYTES));
  try {
    const body = blob.subarray(12, blob.length - TAG_BYTES);
    return Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}

/**
 * The base64 text that `bytes` turns into when embedded in a longer base64(url) string, for each
 * of the three possible alignments: only whole 3-byte groups inside `bytes` are kept.
 */
export function base64Forms(bytes: Buffer): string[] {
  const forms: string[] = [];
  for (const offset of [0, 1, 2]) {
    const padded = Buffer.concat([Buffer.alloc(offset), bytes]);
    const first = offset === 0 ? 0 : 3;
    const last = Math.floor(padded.length / 3) * 3;
    if (last - first < 12) continue;
    const url = padded.subarray(first, last).toString('base64url');
    forms.push(url, url.replaceAll('-', '+').replaceAll('_', '/'));
  }
  return forms;
}

/** Every encoding we look for: raw, hex (both cases) and base64(url) at every alignment. */
export function byteForms(bytes: Buffer): Buffer[] {
  const hex = bytes.toString('hex');
  return [
    bytes,
    Buffer.from(hex),
    Buffer.from(hex.toUpperCase()),
    ...base64Forms(bytes).map((f) => Buffer.from(f)),
  ];
}

/** A string marker: its UTF-8 forms, plus UTF-16 and JSON \u-escaped text. */
export function textForms(text: string): Buffer[] {
  const escaped = text.replace(
    /[\u0080-￿]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
  return [
    ...byteForms(Buffer.from(text, 'utf8')),
    Buffer.from(text, 'utf16le'),
    Buffer.from(escaped),
    Buffer.from(escaped.toUpperCase()),
  ];
}

/** Every file under `dir`, recursively. */
export async function filesUnder(dir: string): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...(await filesUnder(path)));
    else found.push(path);
  }
  return found;
}
