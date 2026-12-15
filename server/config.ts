import { resolve } from 'node:path';
import {
  MAX_KDF_ITERATIONS,
  MIN_KDF_ITERATIONS,
  type OperatorDetails,
} from '../shared/contract.ts';
import { checkOperatorName, checkOperatorUrl, type OperatorLink } from '../shared/operator.ts';
import { MIN_FILE_CHARGE } from './domain/records.ts';
import { parseCidrList } from './lib/ip.ts';
import type { LogLevel } from './lib/logger.ts';
import { RUNTIME, type Runtime } from './lib/runtime.ts';
import { parseBytes, parseDuration } from './lib/units.ts';

/** Where the page comes from: a folder (DD_WEB_DIR), or the files built into the single file (M10). */
export type WebSource =
  | { readonly kind: 'folder'; readonly dir: string }
  | { readonly kind: 'embedded'; readonly files: ReadonlyMap<string, Uint8Array> };

/** Runtime configuration from `DD_*` environment variables (docs/PLAN.md §6). */
export interface Config {
  readonly host: string;
  readonly port: number;
  readonly dataDir: string;
  readonly web: WebSource;
  /**
   * URL path the app is served under (DD_BASE_PATH): '' at the site's root, otherwise '/a' or
   * '/a/b', without a trailing slash. Every route, static file and `/healthz` lives below it.
   */
  readonly basePath: string;
  /**
   * Cover mode (DD_COVER, M13): the site's root shows an image compressor, and the app's own files
   * are served only to a browser that has opened a drop with files, or checked a valid key, from a
   * picture of ours (the cover cookie).
   */
  readonly cover: boolean;
  /** Who runs the instance, and links to their pages (DD_OPERATOR_*, M17); null when none is set. */
  readonly operator: OperatorDetails | null;
  readonly logLevel: LogLevel;
  /** CIDRs whose `X-Real-IP` header is trusted. */
  readonly trustedProxies: readonly string[];
  /** Used only when a new instance is created; an existing instance keeps its own value. */
  readonly kdfIterations: number;
  readonly powDifficulty: number;
  readonly ticketTtlMs: number;
  readonly burnGraceMs: number;
  readonly partialIdleMs: number;
  readonly limits: {
    readonly maxFileBytes: number;
    readonly maxDropBytes: number;
    readonly maxDropFiles: number;
    readonly keyDailyBytes: number;
    readonly keyLiveBytes: number;
    /** Files a key may have stored at once (default; overridable per key). */
    readonly keyLiveFiles: number;
    readonly maxTotalBytes: number;
    /** Files stored in total, uploads in progress included: bounds the index and the inodes used. */
    readonly maxTotalFiles: number;
    readonly minFreeBytes: number;
    readonly minFreePercent: number;
  };
  readonly ttl: {
    readonly choicesSeconds: readonly number[];
    readonly defaultSeconds: number;
    readonly maxSeconds: number;
  };
  readonly rates: {
    readonly sessionsPerIpHour: number;
    /** Sessions opening an empty drop, from everyone, before the PoW gets harder (review M6). */
    readonly emptyOpensPerHour: number;
    readonly uploadsPerIpHour: number;
    readonly activeUploadsPerIp: number;
  };
  readonly blobFallbackWarnBytes: number;
}

export type Env = Readonly<Record<string, string | undefined>>;

export class ConfigError extends Error {
  override readonly name = 'ConfigError';
}

const DEFAULTS = {
  DD_HOST: '127.0.0.1',
  DD_PORT: '8080',
  DD_DATA_DIR: 'data',
  DD_WEB_DIR: 'web/dist',
  DD_BASE_PATH: '/',
  DD_COVER: 'off',
  DD_OPERATOR_NAME: '',
  DD_OPERATOR_PRIVACY_URL: '',
  DD_OPERATOR_IMPRINT_URL: '',
  DD_OPERATOR_CONTACT_URL: '',
  DD_LOG_LEVEL: 'info',
  DD_TRUSTED_PROXIES: '127.0.0.1/32, ::1/128, 172.16.0.0/12',
  DD_KDF_ITERATIONS: '600000',
  DD_POW_DIFFICULTY: '19',
  DD_TICKET_TTL: '6h',
  DD_BURN_GRACE: '5m',
  DD_PARTIAL_IDLE: '10m',
  DD_MAX_FILE_BYTES: '1GiB',
  DD_MAX_DROP_BYTES: '2GiB',
  DD_MAX_DROP_FILES: '50',
  DD_KEY_DAILY_BYTES: '5GiB',
  DD_KEY_LIVE_BYTES: '5GiB',
  DD_KEY_LIVE_FILES: '10000',
  DD_MAX_TOTAL_BYTES: '20GiB',
  DD_MAX_TOTAL_FILES: '100000',
  DD_MIN_FREE_BYTES: '5GiB',
  DD_MIN_FREE_PERCENT: '10',
  DD_TTL_CHOICES: '1h,1d,3d,7d',
  DD_DEFAULT_TTL: '1d',
  DD_MAX_TTL: '7d',
  DD_SESSIONS_PER_IP_HOUR: '30',
  DD_EMPTY_OPENS_PER_HOUR: '300',
  DD_UPLOADS_PER_IP_HOUR: '200',
  DD_ACTIVE_UPLOADS_PER_IP: '4',
  DD_BLOB_FALLBACK_WARN_BYTES: '256MiB',
} as const;

type Key = keyof typeof DEFAULTS;

/** The operator's settings (M17), by the field each one fills. */
const OPERATOR_KEYS = {
  name: 'DD_OPERATOR_NAME',
  privacyUrl: 'DD_OPERATOR_PRIVACY_URL',
  imprintUrl: 'DD_OPERATOR_IMPRINT_URL',
  contactUrl: 'DD_OPERATOR_CONTACT_URL',
} as const satisfies Readonly<Record<keyof OperatorDetails, Key>>;

const KNOWN_KEYS: ReadonlySet<string> = new Set(Object.keys(DEFAULTS));
const LOG_LEVELS: readonly LogLevel[] = ['debug', 'info', 'warn', 'error'];

/**
 * Reads the settings from `env`. A relative DD_DATA_DIR or DD_WEB_DIR resolves against
 * `runtime.home`: the project folder from source, the single file's folder in it (M10).
 */
export function loadConfig(env: Env = process.env, runtime: Runtime = RUNTIME): Config {
  const unknown = Object.keys(env).filter((k) => k.startsWith('DD_') && !KNOWN_KEYS.has(k));
  if (unknown.length > 0) {
    throw new ConfigError(`unknown setting(s): ${unknown.sort().join(', ')} (typo?)`);
  }

  const raw = (key: Key): string => env[key] ?? DEFAULTS[key];
  const field = <T>(key: Key, parse: (text: string) => T): T => {
    try {
      return parse(raw(key));
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      throw new ConfigError(`${key}: ${reason}`);
    }
  };
  const int = (min: number, max: number) => (text: string) => {
    if (!/^\d+$/.test(text.trim())) throw new RangeError(`must be an integer, got "${text}"`);
    const n = Number(text);
    if (n < min || n > max) throw new RangeError(`must be between ${min} and ${max}, got ${n}`);
    return n;
  };
  const bytes = (min: number) => (text: string) => {
    const n = parseBytes(text);
    if (n < min) throw new RangeError(`must be at least ${min} bytes`);
    return n;
  };
  const duration = (minMs: number) => (text: string) => {
    const ms = parseDuration(text);
    if (ms < minMs) throw new RangeError(`must be at least ${minMs} ms`);
    return ms;
  };
  /** An operator setting: unset when empty (or only spaces), otherwise checked. */
  const optional = (key: Key, check: (text: string) => string): string | undefined =>
    field(key, (t) => (t.trim() === '' ? undefined : check(t)));
  const link = (name: OperatorLink) => (text: string) => checkOperatorUrl(name, text);
  const seconds = (text: string) => {
    const ms = parseDuration(text);
    if (ms < 60_000 || ms % 1000 !== 0) throw new RangeError(`must be whole seconds, at least 1m`);
    return ms / 1000;
  };

  const config: Config = {
    host: raw('DD_HOST'),
    port: field('DD_PORT', parsePort),
    dataDir: resolve(runtime.home, raw('DD_DATA_DIR')),
    web: webSource(env, runtime),
    basePath: field('DD_BASE_PATH', parseBasePath),
    cover: field('DD_COVER', (t) => {
      if (t !== 'on' && t !== 'off') throw new RangeError('must be on or off');
      return t === 'on';
    }),
    operator: operatorDetails({
      name: optional(OPERATOR_KEYS.name, checkOperatorName),
      privacyUrl: optional(OPERATOR_KEYS.privacyUrl, link('privacyUrl')),
      imprintUrl: optional(OPERATOR_KEYS.imprintUrl, link('imprintUrl')),
      contactUrl: optional(OPERATOR_KEYS.contactUrl, link('contactUrl')),
    }),
    logLevel: field('DD_LOG_LEVEL', (t) => {
      if (!(LOG_LEVELS as readonly string[]).includes(t)) {
        throw new RangeError(`must be one of ${LOG_LEVELS.join(', ')}`);
      }
      return t as LogLevel;
    }),
    trustedProxies: field('DD_TRUSTED_PROXIES', parseCidrList),
    kdfIterations: field('DD_KDF_ITERATIONS', int(MIN_KDF_ITERATIONS, MAX_KDF_ITERATIONS)),
    powDifficulty: field('DD_POW_DIFFICULTY', int(0, 40)),
    ticketTtlMs: field('DD_TICKET_TTL', duration(60_000)),
    burnGraceMs: field('DD_BURN_GRACE', duration(0)),
    partialIdleMs: field('DD_PARTIAL_IDLE', duration(60_000)),
    limits: {
      maxFileBytes: field('DD_MAX_FILE_BYTES', bytes(1)),
      maxDropBytes: field('DD_MAX_DROP_BYTES', bytes(1)),
      maxDropFiles: field('DD_MAX_DROP_FILES', int(1, 10_000)),
      keyDailyBytes: field('DD_KEY_DAILY_BYTES', bytes(1)),
      keyLiveBytes: field('DD_KEY_LIVE_BYTES', bytes(1)),
      keyLiveFiles: field('DD_KEY_LIVE_FILES', int(1, 100_000_000)),
      maxTotalBytes: field('DD_MAX_TOTAL_BYTES', bytes(1)),
      maxTotalFiles: field('DD_MAX_TOTAL_FILES', int(1, 100_000_000)),
      minFreeBytes: field('DD_MIN_FREE_BYTES', bytes(0)),
      minFreePercent: field('DD_MIN_FREE_PERCENT', int(0, 99)),
    },
    ttl: {
      choicesSeconds: field('DD_TTL_CHOICES', (t) => t.split(',').map((c) => seconds(c))),
      defaultSeconds: field('DD_DEFAULT_TTL', seconds),
      maxSeconds: field('DD_MAX_TTL', seconds),
    },
    rates: {
      sessionsPerIpHour: field('DD_SESSIONS_PER_IP_HOUR', int(1, 1_000_000)),
      emptyOpensPerHour: field('DD_EMPTY_OPENS_PER_HOUR', int(1, 100_000_000)),
      uploadsPerIpHour: field('DD_UPLOADS_PER_IP_HOUR', int(1, 1_000_000)),
      activeUploadsPerIp: field('DD_ACTIVE_UPLOADS_PER_IP', int(1, 1000)),
    },
    blobFallbackWarnBytes: field('DD_BLOB_FALLBACK_WARN_BYTES', bytes(0)),
  };
  checkConsistency(config);
  return config;
}

function checkConsistency(c: Config): void {
  const { limits, ttl } = c;
  const fail = (message: string): never => {
    throw new ConfigError(message);
  };
  if (limits.maxFileBytes > limits.maxDropBytes) {
    fail('DD_MAX_FILE_BYTES exceeds DD_MAX_DROP_BYTES');
  }
  if (limits.maxDropBytes > limits.maxTotalBytes) {
    fail('DD_MAX_DROP_BYTES exceeds DD_MAX_TOTAL_BYTES');
  }
  if (limits.maxDropFiles > limits.maxTotalFiles) {
    fail('DD_MAX_DROP_FILES exceeds DD_MAX_TOTAL_FILES');
  }
  if (limits.maxFileBytes > limits.keyDailyBytes || limits.maxFileBytes > limits.keyLiveBytes) {
    fail(
      'DD_MAX_FILE_BYTES exceeds a per-key quota, so a maximum-size file could never be uploaded',
    );
  }
  // Every file counts as at least MIN_FILE_CHARGE in these quotas (review M2).
  for (const [name, value] of [
    ['DD_MAX_DROP_BYTES', limits.maxDropBytes],
    ['DD_KEY_DAILY_BYTES', limits.keyDailyBytes],
    ['DD_KEY_LIVE_BYTES', limits.keyLiveBytes],
  ] as const) {
    if (value < MIN_FILE_CHARGE) {
      fail(`${name} is below ${MIN_FILE_CHARGE / 1024} KiB, the least any file counts for`);
    }
  }
  if (new Set(ttl.choicesSeconds).size !== ttl.choicesSeconds.length) {
    fail('DD_TTL_CHOICES contains duplicates');
  }
  if (ttl.choicesSeconds.some((s) => s > ttl.maxSeconds)) {
    fail('DD_TTL_CHOICES contains a value above DD_MAX_TTL');
  }
  if (!ttl.choicesSeconds.includes(ttl.defaultSeconds)) {
    fail('DD_DEFAULT_TTL must be one of DD_TTL_CHOICES');
  }
  if (c.cover && c.basePath !== '') {
    fail('DD_COVER=on needs the site’s root: unset DD_BASE_PATH');
  }
  if (c.cover && c.operator) {
    // The cover names nothing (M13), and its page's settings are public (M14).
    const set = (Object.keys(c.operator) as (keyof OperatorDetails)[]).map((k) => OPERATOR_KEYS[k]);
    fail(`DD_COVER=on shows no operator details: unset ${set.join(', ')}`);
  }
}

/** The details that are set, or null when none is. */
function operatorDetails(
  details: Readonly<Record<keyof OperatorDetails, string | undefined>>,
): OperatorDetails | null {
  const set = Object.entries(details).filter(([, value]) => value !== undefined);
  return set.length > 0 ? (Object.fromEntries(set) as OperatorDetails) : null;
}

/** The single file serves the page built into it, so a folder for the page would go unused. */
function webSource(env: Env, runtime: Runtime): WebSource {
  if (runtime.web === null) {
    return { kind: 'folder', dir: resolve(runtime.home, env.DD_WEB_DIR ?? DEFAULTS.DD_WEB_DIR) };
  }
  if (env.DD_WEB_DIR !== undefined) {
    throw new ConfigError('DD_WEB_DIR: the single file serves the page built into it; unset it');
  }
  return { kind: 'embedded', files: runtime.web };
}

/** One path segment: URL-safe without encoding, and never `.`, `..` or hidden-looking. */
const BASE_PATH_SEGMENT = /^[A-Za-z0-9_~-][A-Za-z0-9._~-]*$/;

/**
 * Normalises DD_BASE_PATH. '' and '/' mean the site's root (''); otherwise a path such as
 * `/drop` or `/tools/drop/` becomes `/drop` or `/tools/drop` (no trailing slash). Each segment
 * may hold letters, digits, `-`, `_`, `~` and `.` (not first), so the path never needs
 * percent-encoding and can't contain `.` or `..`.
 */
export function parseBasePath(raw: string): string {
  if (raw === '' || raw === '/') return '';
  const path = raw.endsWith('/') ? raw.slice(0, -1) : raw;
  const [root, ...segments] = path.split('/');
  if (root !== '' || !segments.every((s) => BASE_PATH_SEGMENT.test(s))) {
    throw new RangeError(
      `must be "/" or a path such as /drop or /tools/drop (letters, digits, "-", "_", "~", and "." after the first character of a segment), got "${raw}"`,
    );
  }
  return path;
}

/** Accepts 0 (ephemeral, used by tests) through 65535. */
export function parsePort(raw: string): number {
  if (!/^\d{1,5}$/.test(raw) || Number(raw) > 65535) {
    throw new RangeError(`must be an integer between 0 and 65535, got "${raw}"`);
  }
  return Number(raw);
}
