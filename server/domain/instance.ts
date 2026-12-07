/**
 * Per-deployment identity in `<data>/instance.json`: the public KDF salt and iteration count (part of
 * every drop's key derivation) and the private server secret (drop folder names, token signing).
 * Losing it makes every stored drop unreachable, so startup refuses to replace it silently.
 */
import { randomBytes } from 'node:crypto';
import { mkdir, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import {
  FORMAT_VERSION,
  KDF_SALT_BYTES,
  MAX_KDF_ITERATIONS,
  MIN_KDF_ITERATIONS,
} from '../../shared/contract.ts';
import { type Bytes, base64urlDecode, base64urlEncode } from '../../shared/encoding.ts';
import { isNotFound, readJsonFile, writeFileAtomic } from '../lib/atomic-fs.ts';
import type { Clock } from '../lib/clock.ts';
import type { Logger } from '../lib/logger.ts';

export const INSTANCE_FILE = 'instance.json';
export const DROPS_DIR = 'drops';
const SECRET_BYTES = 32;

export interface Instance {
  readonly formatVersion: typeof FORMAT_VERSION;
  /** base64url, public (served in /api/v1/config). */
  readonly kdfSalt: string;
  readonly kdfIterations: number;
  readonly serverSecret: Bytes;
  readonly createdAt: number;
}

export class InstanceError extends Error {
  override readonly name = 'InstanceError';
}

export interface InstanceOptions {
  readonly kdfIterations: number;
  readonly clock: Clock;
  readonly logger: Logger;
}

export async function loadOrCreateInstance(
  dataDir: string,
  options: InstanceOptions,
): Promise<Instance> {
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const path = join(dataDir, INSTANCE_FILE);
  let json: unknown;
  try {
    json = await readJsonFile(path);
  } catch {
    throw new InstanceError(`${path} is unreadable or not valid JSON; restore it from a backup`);
  }

  if (json === null) {
    if (await hasDrops(dataDir)) {
      throw new InstanceError(
        `${path} is missing but ${join(dataDir, DROPS_DIR)} holds data. Restore instance.json from a ` +
          'backup: a new one would make every existing drop unreadable.',
      );
    }
    const instance: Instance = {
      formatVersion: FORMAT_VERSION,
      kdfSalt: base64urlEncode(randomBytes(KDF_SALT_BYTES)),
      kdfIterations: options.kdfIterations,
      serverSecret: new Uint8Array(randomBytes(SECRET_BYTES)),
      createdAt: options.clock.now(),
    };
    await writeFileAtomic(path, `${JSON.stringify(serialise(instance), null, 2)}\n`, 0o600);
    options.logger.info('instance.created', { kdfIterations: instance.kdfIterations });
    return instance;
  }

  const instance = parseInstance(json, path);
  if (instance.kdfIterations !== options.kdfIterations) {
    options.logger.warn('instance.kdf_iterations_fixed', {
      configured: options.kdfIterations,
      used: instance.kdfIterations,
    });
  }
  return instance;
}

async function hasDrops(dataDir: string): Promise<boolean> {
  try {
    return (await readdir(join(dataDir, DROPS_DIR))).length > 0;
  } catch (err) {
    if (isNotFound(err)) return false;
    throw err;
  }
}

function serialise(instance: Instance): Record<string, unknown> {
  return {
    formatVersion: instance.formatVersion,
    kdfSalt: instance.kdfSalt,
    kdfIterations: instance.kdfIterations,
    serverSecret: base64urlEncode(instance.serverSecret),
    createdAt: instance.createdAt,
  };
}

function parseInstance(json: unknown, path: string): Instance {
  const fail = (reason: string): never => {
    throw new InstanceError(`${path}: ${reason}`);
  };
  if (typeof json !== 'object' || json === null) return fail('not an object');
  const o = json as Record<string, unknown>;
  if (o.formatVersion !== FORMAT_VERSION) {
    return fail(
      `format version ${String(o.formatVersion)} is not supported (expected ${FORMAT_VERSION})`,
    );
  }
  const bytesOf = (value: unknown, length: number, name: string): Bytes => {
    try {
      if (typeof value === 'string') {
        const bytes = base64urlDecode(value);
        if (bytes.length === length) return bytes;
      }
    } catch {
      // fall through
    }
    return fail(`${name} must be ${length} base64url bytes`);
  };
  bytesOf(o.kdfSalt, KDF_SALT_BYTES, 'kdfSalt');
  const serverSecret = bytesOf(o.serverSecret, SECRET_BYTES, 'serverSecret');
  const iterations = o.kdfIterations;
  if (
    typeof iterations !== 'number' ||
    !Number.isInteger(iterations) ||
    iterations < MIN_KDF_ITERATIONS ||
    iterations > MAX_KDF_ITERATIONS
  ) {
    return fail('kdfIterations out of range');
  }
  if (typeof o.createdAt !== 'number' || !Number.isSafeInteger(o.createdAt)) {
    return fail('createdAt must be an integer');
  }
  return {
    formatVersion: FORMAT_VERSION,
    kdfSalt: o.kdfSalt as string,
    kdfIterations: iterations,
    serverSecret,
    createdAt: o.createdAt,
  };
}
