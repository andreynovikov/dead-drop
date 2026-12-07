import { randomBytes } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DROPS_DIR, INSTANCE_FILE } from '../../server/domain/instance.ts';
import type { FileRecord } from '../../server/domain/records.ts';
import { createLogger, type Logger } from '../../server/lib/logger.ts';
import { FILE_SALT_BYTES, ID_BYTES, KDF_SALT_BYTES } from '../../shared/contract.ts';
import { base64urlEncode } from '../../shared/encoding.ts';
import { cipherSize } from '../../shared/layout.ts';

export function newFileId(): string {
  return base64urlEncode(randomBytes(ID_BYTES));
}

export function newDropKey(): string {
  return randomBytes(32).toString('hex');
}

/** A valid published-file record created at `now` that lives for a day. */
export function sampleRecord(now: number, overrides: Partial<FileRecord> = {}): FileRecord {
  return {
    v: 1,
    id: newFileId(),
    size: 1000,
    fileSalt: base64urlEncode(randomBytes(FILE_SALT_BYTES)),
    meta: base64urlEncode(randomBytes(64)),
    burn: false,
    createdAt: now,
    expiresAt: now + 86_400_000,
    claimedAt: null,
    keyId: 'k1',
    ...overrides,
  };
}

export interface DropFileOptions {
  /** Ciphertext length to write; defaults to the size the record implies. null: no .bin at all. */
  readonly binBytes?: number | null;
  /** Written instead of the record's JSON (for corrupt-record fixtures). */
  readonly rawJson?: string;
}

/** Writes `drops/<dropKey>/<id>.json` (+ `.bin`) the way the upload flow publishes them. */
export async function writeDropFile(
  dataDir: string,
  dropKey: string,
  record: FileRecord,
  options: DropFileOptions = {},
): Promise<{ readonly dir: string; readonly json: string; readonly bin: string }> {
  const dir = join(dataDir, DROPS_DIR, dropKey);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const json = join(dir, `${record.id}.json`);
  const bin = join(dir, `${record.id}.bin`);
  const binBytes = options.binBytes === undefined ? cipherSize(record.size) : options.binBytes;
  if (binBytes !== null) await writeFile(bin, Buffer.alloc(binBytes));
  await writeFile(json, options.rawJson ?? JSON.stringify(record));
  return { dir, json, bin };
}

/** Logger that keeps every line (parsed) for assertions. */
export function captureLogger(): {
  readonly logger: Logger;
  readonly lines: Record<string, unknown>[];
} {
  const lines: Record<string, unknown>[] = [];
  return { logger: createLogger((line) => lines.push(JSON.parse(line)), 'debug'), lines };
}

export interface InstanceFixture {
  readonly serverSecret: Uint8Array;
  readonly kdfSalt: string;
  readonly kdfIterations: number;
}

/**
 * Writes instance.json, as a first start would. Seeding drops/ without it trips the orphan
 * protection (by design), so fixtures that pre-populate drops call this first.
 */
export async function writeInstanceFile(
  dataDir: string,
  options: Partial<InstanceFixture> = {},
): Promise<InstanceFixture> {
  const instance: InstanceFixture = {
    serverSecret: options.serverSecret ?? randomBytes(32),
    kdfSalt: options.kdfSalt ?? base64urlEncode(randomBytes(KDF_SALT_BYTES)),
    kdfIterations: options.kdfIterations ?? 100_000,
  };
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const json = {
    formatVersion: 1,
    kdfSalt: instance.kdfSalt,
    kdfIterations: instance.kdfIterations,
    serverSecret: base64urlEncode(instance.serverSecret),
    createdAt: Date.now(),
  };
  await writeFile(join(dataDir, INSTANCE_FILE), JSON.stringify(json), { mode: 0o600 });
  return instance;
}
