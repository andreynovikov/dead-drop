/**
 * Upload keys (implementation_plan.md §5): the operator-managed list in `<data>/keys.json`.
 * Only the CLI writes that file; the server polls it. Keys are random 256-bit tokens and only
 * their SHA-256 is stored, so a leaked keys.json (or backup) can't be used to upload.
 * Everything here is pure: the CLI and the server do their own I/O.
 */
import { createHash, randomBytes as nodeRandomBytes } from 'node:crypto';
import { UPLOAD_KEY_PATTERN, UPLOAD_KEY_PREFIX } from '../../shared/contract.ts';
import { base64urlEncode } from '../../shared/encoding.ts';
import { parseDuration } from '../lib/units.ts';
import { KEY_ID_PATTERN } from './records.ts';

export const KEYS_FILE = 'keys.json';
export { UPLOAD_KEY_PATTERN, UPLOAD_KEY_PREFIX };
/** Starts with a letter or digit; then letters, digits, spaces and `. _ @ + -`; 1–64 chars. */
export const KEY_LABEL_PATTERN = /^[\p{L}\p{N}][\p{L}\p{N} ._@+-]{0,63}$/u;

const KEY_SECRET_BYTES = 32;
const KEY_ID_BYTES = 6;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const DAY_MS = 86_400_000;

export interface KeyQuota {
  /** Bytes per rolling 24 h; absent → DD_KEY_DAILY_BYTES. */
  readonly dailyBytes?: number;
  /** Bytes stored at once; absent → DD_KEY_LIVE_BYTES. */
  readonly liveBytes?: number;
  /** Files stored at once; absent → DD_KEY_LIVE_FILES. */
  readonly liveFiles?: number;
}

export interface KeyRecord {
  readonly id: string;
  readonly label: string;
  /** Hex SHA-256 of the full key string. */
  readonly sha256: string;
  readonly createdAt: number;
  readonly expiresAt?: number;
  readonly quota: KeyQuota;
  readonly revokedAt?: number;
  /** Delete every file uploaded with this key. Only valid on a revoked key; the server does it. */
  readonly purge?: boolean;
}

export interface KeysFile {
  readonly version: 1;
  readonly keys: readonly KeyRecord[];
}

export type KeyStatus = 'active' | 'expired' | 'revoked';

export const EMPTY_KEYS_FILE: KeysFile = { version: 1, keys: [] };

/** keys.json doesn't match the schema. Messages name fields, never values. */
export class KeysFileError extends Error {
  override readonly name = 'KeysFileError';
}

/** A key operation the operator asked for can't be done (unknown label, duplicate, …). */
export class KeyCommandError extends Error {
  override readonly name = 'KeyCommandError';
}

export function hashKey(key: string): string {
  return createHash('sha256').update(key, 'utf8').digest('hex');
}

/** A key's limits: its own quotas, or the server's defaults where it has none. */
export interface KeyLimits {
  /** Bytes uploaded in any 24 hours. */
  readonly dailyBytes: number;
  /** Bytes stored at once. */
  readonly liveBytes: number;
  /** Files stored at once: empty files cost no bytes, so only this limits them (review M2). */
  readonly liveFiles: number;
}

/** The one place that resolves a key's limits (DD_KEY_DAILY_BYTES, …_LIVE_BYTES, …_LIVE_FILES). */
export function keyLimits(
  record: KeyRecord,
  defaults: {
    readonly keyDailyBytes: number;
    readonly keyLiveBytes: number;
    readonly keyLiveFiles: number;
  },
): KeyLimits {
  return {
    dailyBytes: record.quota.dailyBytes ?? defaults.keyDailyBytes,
    liveBytes: record.quota.liveBytes ?? defaults.keyLiveBytes,
    liveFiles: record.quota.liveFiles ?? defaults.keyLiveFiles,
  };
}

export function keyStatus(record: KeyRecord, now: number): KeyStatus {
  if (record.revokedAt !== undefined) return 'revoked';
  if (record.expiresAt !== undefined && record.expiresAt <= now) return 'expired';
  return 'active';
}

function normaliseLabel(label: string): string {
  return label.normalize('NFC').trim();
}

/** Labels compare case-insensitively, so "Alice" and "alice" can't both be live. */
function sameLabel(a: string, b: string): boolean {
  return normaliseLabel(a).toLowerCase() === normaliseLabel(b).toLowerCase();
}

// ─── Parsing ──────────────────────────────────────────────────────────────────

const RECORD_FIELDS = new Set([
  'id',
  'label',
  'sha256',
  'createdAt',
  'expiresAt',
  'quota',
  'revokedAt',
  'purge',
]);
const QUOTA_FIELDS = new Set(['dailyBytes', 'liveBytes', 'liveFiles']);

const isTime = (v: unknown): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const isPositive = (v: unknown): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v > 0;

/**
 * Strict validation, because the file may be edited by hand: unknown fields (likely typos) and
 * duplicates are errors. Optional fields may be absent or null.
 */
export function parseKeysFile(value: unknown): KeysFile {
  const fail = (message: string): never => {
    throw new KeysFileError(message);
  };
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return fail('must be a JSON object with "version" and "keys"');
  }
  const top = value as Record<string, unknown>;
  if (top.version !== 1) return fail('unsupported "version" (expected 1)');
  if (!Array.isArray(top.keys)) return fail('"keys" must be an array');
  const extra = Object.keys(top).filter((k) => k !== 'version' && k !== 'keys');
  if (extra.length > 0) return fail(`unknown field(s): ${extra.join(', ')}`);

  const keys: KeyRecord[] = [];
  const ids = new Set<string>();
  const hashes = new Set<string>();
  const liveLabels = new Set<string>();

  top.keys.forEach((entry: unknown, i: number) => {
    const at = (field: string) => `keys[${i}].${field}`;
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      fail(`keys[${i}] must be an object`);
    }
    const o = entry as Record<string, unknown>;
    const unknown = Object.keys(o).filter((k) => !RECORD_FIELDS.has(k));
    if (unknown.length > 0) fail(`keys[${i}] has unknown field(s): ${unknown.join(', ')}`);
    const optional = <T>(field: string, check: (v: unknown) => v is T, what: string) => {
      const v = o[field];
      if (v === undefined || v === null) return undefined;
      if (!check(v)) fail(`${at(field)} must be ${what}`);
      return v as T;
    };

    if (typeof o.id !== 'string' || !KEY_ID_PATTERN.test(o.id)) fail(`${at('id')} is invalid`);
    if (typeof o.label !== 'string' || !KEY_LABEL_PATTERN.test(o.label)) {
      fail(`${at('label')} is invalid`);
    }
    if (typeof o.sha256 !== 'string' || !SHA256_HEX.test(o.sha256)) {
      fail(`${at('sha256')} must be 64 lowercase hex characters`);
    }
    if (!isTime(o.createdAt)) fail(`${at('createdAt')} must be a timestamp in ms`);
    const expiresAt = optional('expiresAt', isTime, 'a timestamp in ms');
    const revokedAt = optional('revokedAt', isTime, 'a timestamp in ms');
    const purge = optional('purge', (v): v is boolean => typeof v === 'boolean', 'true or false');
    if (purge && revokedAt === undefined) fail(`${at('purge')} requires revokedAt`);

    let quota: KeyQuota = {};
    if (o.quota !== undefined && o.quota !== null) {
      if (typeof o.quota !== 'object' || Array.isArray(o.quota))
        fail(`${at('quota')} must be an object`);
      const q = o.quota as Record<string, unknown>;
      const unknownQuota = Object.keys(q).filter((k) => !QUOTA_FIELDS.has(k));
      if (unknownQuota.length > 0)
        fail(`${at('quota')} has unknown field(s): ${unknownQuota.join(', ')}`);
      for (const field of QUOTA_FIELDS) {
        const v = q[field];
        if (v !== undefined && v !== null && !isPositive(v)) {
          fail(`${at(`quota.${field}`)} must be a positive integer`);
        }
      }
      quota = {
        ...(isPositive(q.dailyBytes) && { dailyBytes: q.dailyBytes }),
        ...(isPositive(q.liveBytes) && { liveBytes: q.liveBytes }),
        ...(isPositive(q.liveFiles) && { liveFiles: q.liveFiles }),
      };
    }

    const record: KeyRecord = {
      id: o.id as string,
      label: o.label as string,
      sha256: o.sha256 as string,
      createdAt: o.createdAt as number,
      ...(expiresAt !== undefined && { expiresAt }),
      quota,
      ...(revokedAt !== undefined && { revokedAt }),
      ...(purge !== undefined && { purge }),
    };
    if (ids.has(record.id)) fail(`${at('id')} is a duplicate`);
    if (hashes.has(record.sha256)) fail(`${at('sha256')} is a duplicate`);
    const labelKey = normaliseLabel(record.label).toLowerCase();
    if (revokedAt === undefined) {
      if (liveLabels.has(labelKey)) fail(`${at('label')} duplicates another unrevoked key`);
      liveLabels.add(labelKey);
    }
    ids.add(record.id);
    hashes.add(record.sha256);
    keys.push(record);
  });

  return { version: 1, keys };
}

export function serializeKeysFile(file: KeysFile): string {
  return `${JSON.stringify(file, null, 2)}\n`;
}

// ─── Operations (used by the CLI) ────────────────────────────────────────────

export interface NewKeyOptions {
  readonly label: string;
  readonly expiresAt?: number;
  readonly dailyBytes?: number;
  readonly liveBytes?: number;
  readonly liveFiles?: number;
}

export interface AddedKey {
  readonly file: KeysFile;
  readonly record: KeyRecord;
  /** The secret. Shown to the operator once and never stored. */
  readonly key: string;
}

type RandomBytes = (length: number) => Uint8Array;

export function addKey(
  file: KeysFile,
  options: NewKeyOptions,
  now: number,
  random: RandomBytes = nodeRandomBytes,
): AddedKey {
  const label = normaliseLabel(options.label);
  if (!KEY_LABEL_PATTERN.test(label)) {
    throw new KeyCommandError(
      'a label is 1–64 letters, digits, spaces or . _ @ + -, starting with a letter or digit',
    );
  }
  if (file.keys.some((k) => k.revokedAt === undefined && sameLabel(k.label, label))) {
    throw new KeyCommandError(
      `a key labelled "${label}" already exists (revoke it or pick another label)`,
    );
  }
  if (options.expiresAt !== undefined && options.expiresAt <= now) {
    throw new KeyCommandError('the expiry must be in the future');
  }
  for (const quota of [options.dailyBytes, options.liveBytes, options.liveFiles]) {
    if (quota !== undefined && !isPositive(quota)) {
      throw new KeyCommandError('quotas must be positive');
    }
  }

  const key = `${UPLOAD_KEY_PREFIX}${base64urlEncode(random(KEY_SECRET_BYTES))}`;
  let id: string;
  // An ID is typed on the command line (`keys revoke <id>`), where a leading "-" reads as an option.
  do id = base64urlEncode(random(KEY_ID_BYTES));
  while (id.startsWith('-') || file.keys.some((k) => k.id === id));

  const record: KeyRecord = {
    id,
    label,
    sha256: hashKey(key),
    createdAt: now,
    ...(options.expiresAt !== undefined && { expiresAt: options.expiresAt }),
    quota: {
      ...(options.dailyBytes !== undefined && { dailyBytes: options.dailyBytes }),
      ...(options.liveBytes !== undefined && { liveBytes: options.liveBytes }),
      ...(options.liveFiles !== undefined && { liveFiles: options.liveFiles }),
    },
  };
  return { file: { version: 1, keys: [...file.keys, record] }, record, key };
}

export interface RevokedKey {
  readonly file: KeysFile;
  readonly record: KeyRecord;
  /** False when only a purge was added to a key that was already revoked. */
  readonly newlyRevoked: boolean;
}

/** `selector` is a key ID or a label. A revoked key can still be revoked again to add a purge. */
export function revokeKey(
  file: KeysFile,
  selector: string,
  options: { readonly purge: boolean },
  now: number,
): RevokedKey {
  const target = findKey(file, selector);
  if (target.revokedAt !== undefined) {
    if (!options.purge || target.purge) {
      throw new KeyCommandError(
        `key "${target.label}" (${target.id}) is already revoked${target.purge ? ' and purged' : ''}`,
      );
    }
  }
  const record: KeyRecord = {
    ...target,
    revokedAt: target.revokedAt ?? now,
    ...(options.purge && { purge: true }),
  };
  return {
    file: { version: 1, keys: file.keys.map((k) => (k.id === target.id ? record : k)) },
    record,
    newlyRevoked: target.revokedAt === undefined,
  };
}

function findKey(file: KeysFile, selector: string): KeyRecord {
  const byId = file.keys.find((k) => k.id === selector);
  if (byId) return byId;
  const matches = file.keys.filter((k) => sameLabel(k.label, selector));
  const unrevoked = matches.filter((k) => k.revokedAt === undefined);
  if (unrevoked.length === 1 && unrevoked[0]) return unrevoked[0];
  if (matches.length === 1 && matches[0]) return matches[0];
  if (matches.length > 1) {
    throw new KeyCommandError(`several revoked keys are labelled "${selector}"; use the key ID`);
  }
  throw new KeyCommandError(`no key with label or ID "${selector}"`);
}

// ─── Input parsing (CLI) ─────────────────────────────────────────────────────

const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;
const DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/;

/**
 * `--expires`: `YYYY-MM-DD` (valid through that day, UTC), an ISO timestamp with a zone
 * (`2027-01-31T18:00+01:00`), or a duration from now (`30d`, `12h`). Must lie in the future.
 */
export function parseExpiry(text: string, now: number): number {
  const trimmed = text.trim();
  let at: number;
  const date = DATE_ONLY.exec(trimmed);
  if (date) {
    const [, y, m, d] = date.map(Number) as [number, number, number, number];
    const start = Date.UTC(y, m - 1, d);
    const check = new Date(start);
    if (check.getUTCFullYear() !== y || check.getUTCMonth() !== m - 1 || check.getUTCDate() !== d) {
      throw new RangeError(`not a calendar date: "${text}"`);
    }
    at = start + DAY_MS;
  } else if (DATE_TIME.test(trimmed)) {
    at = Date.parse(trimmed);
    if (Number.isNaN(at)) throw new RangeError(`not a valid timestamp: "${text}"`);
  } else if (/^\d/.test(trimmed) && !trimmed.includes('-')) {
    at = now + parseDuration(trimmed);
  } else {
    throw new RangeError(
      `expected YYYY-MM-DD, an ISO timestamp with a time zone, or a duration like 30d: "${text}"`,
    );
  }
  if (at <= now) throw new RangeError(`"${text}" is not in the future`);
  return at;
}
