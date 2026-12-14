/**
 * Drives a test server the way the browser does: web/src/core's ApiClient and DropSession, with
 * real key derivation, in the dialect the server speaks (cover mode's, M14, with DD_COVER=on). The
 * upload helpers send random bytes of the right length instead of real ciphertext (the server
 * can't tell the difference), so quota tests stay fast.
 */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import type { Dirent } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import {
  COVER_API,
  COVER_SETTINGS_META,
  type CreateUploadRequest,
  type CreateUploadResponse,
  ERROR_STATUS,
  type ErrorCode,
  type FileInfo,
  PLAIN_API,
  type PublicConfig,
} from '../../shared/contract.ts';
import { type Bytes, base64urlDecode, base64urlEncode } from '../../shared/encoding.ts';
import { chunkCount, cipherChunkSize } from '../../shared/layout.ts';
import { ApiClient, ApiClientError, type Fetch } from '../../web/src/core/api.ts';
import { checkPassword, generateCode } from '../../web/src/core/password.ts';
import { DropSession } from '../../web/src/core/session.ts';
import { readSettings } from '../../web/src/cover/settings.ts';
import type { TestServer } from './server.ts';

export interface Drop {
  readonly api: ApiClient;
  readonly session: DropSession;
  readonly password: string;
  /** The server-side drop key (HMAC of the lookup ID): where its files live on disk. */
  readonly dropKey: string;
}

export interface OpenOptions {
  /** Defaults to a fresh generated code, i.e. a new empty drop. */
  readonly password?: string;
  readonly fetch?: Fetch;
}

/** An API client for the server, in the dialect it speaks. */
export function clientFor(server: TestServer, fetch?: Fetch): ApiClient {
  return new ApiClient({
    baseUrl: server.appUrl, // the origin plus DD_BASE_PATH, if the test set one
    dialect: server.services.config.cover ? COVER_API : PLAIN_API,
    ...(fetch && { fetch }),
  });
}

/** The public config, as the page gets it: from its route, or in cover mode from the cover's page. */
export async function configOf(server: TestServer): Promise<PublicConfig> {
  if (!server.services.config.cover) return clientFor(server).config();
  const page = await (await fetch(server.appUrl)).text();
  const content = new RegExp(`<meta name="${COVER_SETTINGS_META}" content="([^"]*)"`).exec(page);
  const config = readSettings(content?.[1]);
  assert.ok(config, 'the cover page carries no settings');
  return config;
}

export async function openDrop(server: TestServer, options: OpenOptions = {}): Promise<Drop> {
  const password = options.password ?? generateCode();
  const check = checkPassword(password);
  assert.ok(check.ok, 'test password must be valid');
  const api = clientFor(server, options.fetch);
  const session = await DropSession.open(api, await configOf(server), check.password);
  const dropKey = server.services.secrets.dropKeyFor(base64urlDecode(session.keys.lookupId));
  return { api, session, password, dropKey };
}

/** A well-formed init body with random salt and "metadata" (the server only checks the shape). */
export function fakeUpload(
  size: number,
  overrides: Partial<CreateUploadRequest> = {},
): CreateUploadRequest {
  return {
    size,
    chunkCount: chunkCount(size),
    fileSalt: base64urlEncode(new Uint8Array(randomBytes(16))),
    meta: base64urlEncode(new Uint8Array(randomBytes(64))),
    ttlSeconds: 3600,
    burn: false,
    ...overrides,
  };
}

/** Random bytes of exactly the ciphertext length of chunk `index`. */
export function fakeChunk(size: number, index: number): Bytes {
  return new Uint8Array(randomBytes(cipherChunkSize(size, index)));
}

export function begin(
  drop: Drop,
  key: string,
  size: number,
  overrides: Partial<CreateUploadRequest> = {},
): Promise<CreateUploadResponse> {
  return drop.session.withTicket((t) => drop.api.createUpload(t, key, fakeUpload(size, overrides)));
}

export async function sendChunks(
  drop: Drop,
  uploadId: string,
  size: number,
  indexes: readonly number[] = Array.from({ length: chunkCount(size) }, (_, i) => i),
): Promise<void> {
  for (const index of indexes) {
    await drop.session.withTicket((t) =>
      drop.api.putChunk(t, uploadId, index, fakeChunk(size, index)),
    );
  }
}

export async function complete(drop: Drop, key: string, uploadId: string): Promise<FileInfo> {
  const { file } = await drop.session.withTicket((t) => drop.api.completeUpload(t, key, uploadId));
  return file;
}

export function cancel(drop: Drop, uploadId: string): Promise<void> {
  return drop.session.withTicket((t) => drop.api.cancelUpload(t, uploadId));
}

/** begin → every chunk → complete. */
export async function publish(drop: Drop, key: string, size: number): Promise<FileInfo> {
  const { uploadId } = await begin(drop, key, size);
  await sendChunks(drop, uploadId, size);
  return complete(drop, key, uploadId);
}

/** Asserts the call fails with `code` and the status the contract assigns to it. */
export async function rejectsWith(
  call: Promise<unknown>,
  code: ErrorCode,
): Promise<ApiClientError> {
  try {
    await call;
  } catch (err) {
    assert.ok(err instanceof ApiClientError, `expected ApiClientError, got ${String(err)}`);
    assert.equal(err.code, code, err.message);
    assert.equal(err.status, ERROR_STATUS[code]);
    return err;
  }
  assert.fail(`expected ${code}, but the call succeeded`);
}

/** Every unfinished upload file (`*.part`) under drops/. */
export async function partFiles(dataDir: string): Promise<string[]> {
  const found: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    let entries: Dirent[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (entry.name.endsWith('.part')) found.push(path);
    }
  };
  await walk(join(dataDir, 'drops'));
  return found;
}

/** Strings that must never appear in logs: tickets, IDs, keys, passwords, the client address. */
export function dropSecrets(drop: Drop): string[] {
  return [
    drop.password,
    drop.session.keys.lookupId,
    drop.dropKey,
    drop.session.ticket,
    ...drop.session.files.map((f) => f.id),
  ];
}

export function assertLogsFree(server: TestServer, secrets: Iterable<string>): void {
  const text = server.logText();
  assert.ok(text.length > 0, 'expected some log output');
  for (const secret of new Set(secrets)) {
    assert.ok(secret.length >= 8, `secret too short to check: ${secret}`);
    assert.ok(!text.includes(secret), `logs contain a secret: ${secret.slice(0, 6)}…`);
  }
  assert.ok(!text.includes('127.0.0.1'), 'logs contain the client IP');
}
