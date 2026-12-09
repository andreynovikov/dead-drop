/** On-disk record of a published file: `drops/<dropKey>/<fileId>.json` next to `<fileId>.bin`. */
import {
  FILE_SALT_BYTES,
  type FileInfo,
  ID_PATTERN,
  META_IV_BYTES,
  META_MAX_ENCODED_LENGTH,
  TAG_BYTES,
} from '../../shared/contract.ts';
import { base64urlDecode } from '../../shared/encoding.ts';

/** Upload key IDs (assigned by the key CLI in M3). */
export const KEY_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * What a file counts for in every byte quota and against the disk floor: its plaintext size, but
 * at least what a small file takes on disk, a 4 KiB block for its contents and one for its record.
 * So an empty file isn't free (review M2).
 */
export const MIN_FILE_CHARGE = 8 * 1024;

export const chargedBytes = (size: number): number => Math.max(size, MIN_FILE_CHARGE);

/** Shortest valid meta blob: iv + tag with an empty plaintext, base64url-encoded. */
const META_MIN_ENCODED_LENGTH = Math.ceil(((META_IV_BYTES + TAG_BYTES) * 4) / 3);

export interface FileRecord {
  readonly v: 1;
  readonly id: string;
  /** Plaintext size; the ciphertext size and chunk layout derive from it. */
  readonly size: number;
  readonly fileSalt: string;
  readonly meta: string;
  readonly burn: boolean;
  readonly createdAt: number;
  readonly expiresAt: number;
  /** Set when a downloader confirmed a burn file; it's deleted after the grace period. */
  readonly claimedAt: number | null;
  readonly keyId: string;
}

/**
 * What the in-memory index keeps of a record: all but `meta`, which is up to 4 KiB per file and
 * only needed to list files, so it is read from the record on disk then (REVIEW.md M2).
 */
export type IndexedFile = Omit<FileRecord, 'meta'>;

/** `record` without its meta (a FileRecord carries one even when typed as IndexedFile). */
export function indexed(record: IndexedFile): IndexedFile {
  const { v, id, size, fileSalt, burn, createdAt, expiresAt, claimedAt, keyId } = record;
  return { v, id, size, fileSalt, burn, createdAt, expiresAt, claimedAt, keyId };
}

function isDecodable(text: unknown, length?: number): boolean {
  if (typeof text !== 'string') return false;
  try {
    const bytes = base64urlDecode(text);
    return length === undefined || bytes.length === length;
  } catch {
    return false;
  }
}

/** A per-file salt as clients send it: base64url of FILE_SALT_BYTES. */
export function isValidFileSalt(text: unknown): text is string {
  return isDecodable(text, FILE_SALT_BYTES);
}

/** Encrypted metadata as clients send it: base64url of iv ‖ AES-GCM output, within bounds. */
export function isValidMeta(text: unknown): text is string {
  return (
    typeof text === 'string' &&
    text.length >= META_MIN_ENCODED_LENGTH &&
    text.length <= META_MAX_ENCODED_LENGTH &&
    isDecodable(text)
  );
}

const isTime = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/** Strictly validates a parsed record; returns null if anything is off. */
export function parseFileRecord(value: unknown, expectedId: string): FileRecord | null {
  if (typeof value !== 'object' || value === null) return null;
  const o = value as Record<string, unknown>;
  const valid =
    o.v === 1 &&
    o.id === expectedId &&
    ID_PATTERN.test(expectedId) &&
    typeof o.size === 'number' &&
    Number.isSafeInteger(o.size) &&
    o.size >= 0 &&
    isValidFileSalt(o.fileSalt) &&
    isValidMeta(o.meta) &&
    typeof o.burn === 'boolean' &&
    isTime(o.createdAt) &&
    isTime(o.expiresAt) &&
    o.expiresAt > o.createdAt &&
    (o.claimedAt === null || isTime(o.claimedAt)) &&
    typeof o.keyId === 'string' &&
    KEY_ID_PATTERN.test(o.keyId);
  if (!valid) return null;
  return {
    v: 1,
    id: expectedId,
    size: o.size as number,
    fileSalt: o.fileSalt as string,
    meta: o.meta as string,
    burn: o.burn as boolean,
    createdAt: o.createdAt as number,
    expiresAt: o.expiresAt as number,
    claimedAt: o.claimedAt as number | null,
    keyId: o.keyId as string,
  };
}

export function toFileInfo(record: FileRecord): FileInfo {
  return {
    id: record.id,
    size: record.size,
    fileSalt: record.fileSalt,
    meta: record.meta,
    burn: record.burn,
    createdAt: record.createdAt,
    expiresAt: record.expiresAt,
    claimed: record.claimedAt !== null,
  };
}
