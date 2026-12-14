/**
 * `dead-drop keys …`: the operator's tool for upload keys. It's the only writer of keys.json
 * (under a lock file, so concurrent runs can't lose each other's changes); a running server
 * notices changes within KEYS_POLL_MS. It never touches drops/ or key-usage.json.
 */
import { mkdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { writePicture } from '../shared/picture.ts';
import { type Config, ConfigError, type Env, loadConfig } from './config.ts';
import { KEYS_POLL_MS } from './domain/key-store.ts';
import { readKeyUsageStats } from './domain/key-usage.ts';
import {
  addKey,
  EMPTY_KEYS_FILE,
  KEYS_FILE,
  KeyCommandError,
  type KeyRecord,
  type KeysFile,
  KeysFileError,
  keyLimits,
  keyStatus,
  parseExpiry,
  parseKeysFile,
  revokeKey,
  serializeKeysFile,
} from './domain/keys.ts';
import { scanKeyUsage } from './domain/store.ts';
import { isNotFound, writeFileAtomic } from './lib/atomic-fs.ts';
import { LockedError, withLockFile } from './lib/lock-file.ts';
import { formatBytes, parseBytes } from './lib/units.ts';

export interface CliIo {
  readonly env: Env;
  /** Text, or the bytes of a key picture (`add --picture`). */
  readonly stdout: (data: string | Uint8Array) => void;
  readonly stderr: (text: string) => void;
  readonly now: () => number;
  /** The user the CLI runs as; `process.getuid()` unless a test says otherwise. */
  readonly uid?: () => number | undefined;
  /** stdout is a terminal (`process.stdout.isTTY`), which a picture must not be written to. */
  readonly stdoutIsTerminal?: boolean;
}

export const KEYS_USAGE = `Usage: dead-drop keys <command>

Commands:
  add <label> [--expires WHEN] [--daily SIZE] [--live SIZE] [--files N] [--picture]
      Create an upload key and print it (once). Quote labels that contain spaces.
      WHEN: YYYY-MM-DD (valid through that day, UTC), an ISO timestamp with a
            time zone, or a duration from now such as 30d.
      SIZE: e.g. 500MiB or 2GB. --daily caps bytes per rolling 24 h, --live caps
            bytes stored at once (defaults: DD_KEY_DAILY_BYTES, DD_KEY_LIVE_BYTES).
      N:    --files caps files stored at once (default: DD_KEY_LIVE_FILES).
      --picture writes the key drawn as a picture (PNG) to stdout instead, and
            its text to stderr: dead-drop keys add alice --picture > alice.png
  list
      Show every key with its status and usage.
  revoke <label|id> [--purge]
      Stop accepting a key. --purge also deletes every file uploaded with it
      (also allowed on a key that is already revoked).

The key is printed on stdout and everything else on stderr, so
  KEY=$(dead-drop keys add alice)
captures just the key.
`;

class UsageError extends Error {}

const POLL_SECONDS = KEYS_POLL_MS / 1000;

/** Returns the process exit code: 0 ok, 1 failed, 2 bad usage. */
export async function runKeysCommand(args: readonly string[], io: CliIo): Promise<number> {
  const [command, ...rest] = args;
  try {
    switch (command) {
      case 'add':
        return await add(rest, io);
      case 'list':
        return await list(rest, io);
      case 'revoke':
        return await revoke(rest, io);
      case 'help':
      case '--help':
      case '-h':
        io.stdout(KEYS_USAGE);
        return 0;
      case undefined:
        throw new UsageError('missing command');
      default:
        throw new UsageError(`unknown command "${command}"`);
    }
  } catch (err) {
    if (err instanceof UsageError || isParseArgsError(err)) {
      io.stderr(
        `dead-drop keys: ${(err as Error).message}\nRun "dead-drop keys help" for usage.\n`,
      );
      return 2;
    }
    if (err instanceof ConfigError) {
      io.stderr(`Configuration error: ${err.message}\n`);
      return 1;
    }
    if (err instanceof KeyCommandError || err instanceof LockedError) {
      io.stderr(`dead-drop keys: ${err.message}\n`);
      return 1;
    }
    throw err;
  }
}

function isParseArgsError(err: unknown): boolean {
  return (
    err instanceof TypeError &&
    'code' in err &&
    typeof err.code === 'string' &&
    err.code.startsWith('ERR_PARSE_ARGS')
  );
}

function option<T>(
  name: string,
  value: string | undefined,
  parse: (text: string) => T,
): T | undefined {
  if (value === undefined) return undefined;
  try {
    return parse(value);
  } catch (err) {
    throw new UsageError(`--${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function positiveCount(text: string): number {
  if (!/^\d{1,9}$/.test(text.trim()) || Number(text) < 1) {
    throw new RangeError('must be a whole number from 1');
  }
  return Number(text);
}

function positiveBytes(text: string): number {
  const bytes = parseBytes(text);
  if (bytes <= 0) throw new RangeError('must be more than 0 bytes');
  return bytes;
}

function keysPath(config: Config): string {
  return join(config.dataDir, KEYS_FILE);
}

async function readKeysFile(path: string): Promise<KeysFile> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (err) {
    if (isNotFound(err)) return EMPTY_KEYS_FILE;
    throw err;
  }
  try {
    return parseKeysFile(JSON.parse(text));
  } catch (err) {
    const reason = err instanceof KeysFileError ? err.message : 'not valid JSON';
    throw new KeyCommandError(`${path} is invalid (${reason}); fix it or restore a backup`);
  }
}

/** Read, change and write keys.json under its lock. */
async function updateKeys<T extends { readonly file: KeysFile }>(
  config: Config,
  io: CliIo,
  change: (file: KeysFile) => T,
): Promise<T> {
  await mkdir(config.dataDir, { recursive: true, mode: 0o700 });
  const owner = await writerFor(config.dataDir, io.uid ? io.uid() : process.getuid?.());
  const path = keysPath(config);
  return withLockFile(`${path}.lock`, async () => {
    const result = change(await readKeysFile(path));
    await writeFileAtomic(path, serializeKeysFile(result.file), 0o600, owner);
    return result;
  });
}

/**
 * keys.json is 0600, so the server reads it only if it belongs to the server's user: the owner of
 * the data directory. Anyone else is refused, since a file the server can't read stops uploads
 * (review L4); root writes it and hands it to that owner. Returns the owner to hand it to.
 */
async function writerFor(
  dataDir: string,
  uid: number | undefined,
): Promise<{ uid: number; gid: number } | undefined> {
  const dir = await stat(dataDir);
  if (uid === undefined || uid === dir.uid) return undefined;
  if (uid === 0) return { uid: dir.uid, gid: dir.gid };
  throw new KeyCommandError(
    `${dataDir} belongs to user ${dir.uid}, but this runs as user ${uid}, so the server could not ` +
      'read the keys.json it writes. Run the command as the user that owns the data directory.',
  );
}

const day = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
const minute = (ms: number): string =>
  `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`;

async function add(args: readonly string[], io: CliIo): Promise<number> {
  const { values, positionals } = parseArgs({
    args: [...args],
    options: {
      expires: { type: 'string' },
      daily: { type: 'string' },
      live: { type: 'string' },
      files: { type: 'string' },
      picture: { type: 'boolean', default: false },
    },
    allowPositionals: true,
  });
  const [label] = positionals;
  if (label === undefined || positionals.length !== 1) {
    throw new UsageError('add needs exactly one <label> (quote labels that contain spaces)');
  }
  // Checked before the key exists: a key whose picture went nowhere would be lost.
  if (values.picture && io.stdoutIsTerminal) {
    throw new UsageError('--picture writes a PNG to stdout: redirect it to a file (> key.png)');
  }
  const now = io.now();
  const expiresAt = option('expires', values.expires, (t) => parseExpiry(t, now));
  const dailyBytes = option('daily', values.daily, positiveBytes);
  const liveBytes = option('live', values.live, positiveBytes);
  const liveFiles = option('files', values.files, positiveCount);
  const config = loadConfig(io.env);

  const { record, key } = await updateKeys(config, io, (file) =>
    addKey(file, { label, expiresAt, dailyBytes, liveBytes, liveFiles }, now),
  );

  const { dailyBytes: daily, liveBytes: live, liveFiles: files } = keyLimits(record, config.limits);
  const lines = [
    `Added upload key "${record.label}" (id ${record.id}).`,
    `  expires: ${record.expiresAt === undefined ? 'never' : minute(record.expiresAt)}`,
    `  quotas:  ${formatBytes(daily)} per 24 h, ${formatBytes(live)} and ${files} files stored at once`,
  ];
  if (Math.min(daily, live) < config.limits.maxFileBytes) {
    lines.push(
      `  note:    a quota is below DD_MAX_FILE_BYTES (${formatBytes(config.limits.maxFileBytes)}), ` +
        'so the largest files cannot be uploaded with this key',
    );
  }
  lines.push(`It is shown only this once. A running server accepts it within ${POLL_SECONDS} s.`);
  if (!values.picture) {
    io.stderr(`${lines.join('\n')}\n`);
    io.stdout(`${key}\n`);
    return 0;
  }
  // The text first, so the key isn't lost if drawing it failed.
  lines.push(
    'The picture is the key: anyone who has it can upload until the key is revoked or expires.',
    'It may travel as a photo or as a file, but uncropped. Key pictures are tall and grey;',
    'drop pictures are square and coloured.',
    key,
    '',
  );
  io.stderr(lines.join('\n'));
  io.stdout(await writePicture({ kind: 'key', key }));
  return 0;
}

async function revoke(args: readonly string[], io: CliIo): Promise<number> {
  const { values, positionals } = parseArgs({
    args: [...args],
    options: { purge: { type: 'boolean', default: false } },
    allowPositionals: true,
  });
  const [selector] = positionals;
  if (selector === undefined || positionals.length !== 1) {
    throw new UsageError('revoke needs exactly one <label|id>');
  }
  const config = loadConfig(io.env);
  const now = io.now();
  const { record, newlyRevoked } = await updateKeys(config, io, (file) =>
    revokeKey(file, selector, { purge: values.purge }, now),
  );

  const lines = [
    newlyRevoked
      ? `Revoked upload key "${record.label}" (id ${record.id}). A running server rejects it within ${POLL_SECONDS} s.`
      : `Upload key "${record.label}" (id ${record.id}) was already revoked.`,
  ];
  if (values.purge) {
    const stored = (await scanKeyUsage(config.dataDir, now)).get(record.id) ?? {
      files: 0,
      bytes: 0,
      quotaBytes: 0,
    };
    lines.push(
      stored.files === 0
        ? 'It has no stored files.'
        : `Its ${stored.files} file(s) (${formatBytes(stored.bytes)}) will be deleted by the server ` +
            `within ${POLL_SECONDS} s, or when it next starts.`,
    );
  }
  io.stdout(`${lines.join('\n')}\n`);
  return 0;
}

async function list(args: readonly string[], io: CliIo): Promise<number> {
  parseArgs({ args: [...args], options: {}, allowPositionals: false });
  const config = loadConfig(io.env);
  const file = await readKeysFile(keysPath(config));
  if (file.keys.length === 0) {
    io.stdout(
      'No upload keys, so uploads are disabled.\nAdd one with: dead-drop keys add <label>\n',
    );
    return 0;
  }
  const now = io.now();
  const [usage, stored] = await Promise.all([
    readKeyUsageStats(config.dataDir, now),
    scanKeyUsage(config.dataDir, now),
  ]);

  const status = (k: KeyRecord, files: number): string => {
    if (!k.purge) return keyStatus(k, now);
    return files > 0 ? 'purging' : 'purged';
  };
  const rows = file.keys.map((k) => {
    const used = usage.get(k.id);
    const live = stored.get(k.id) ?? { files: 0, bytes: 0, quotaBytes: 0 };
    const limits = keyLimits(k, config.limits);
    return [
      k.id,
      k.label,
      status(k, live.files),
      day(k.createdAt),
      k.expiresAt === undefined ? 'never' : minute(k.expiresAt),
      `${formatBytes(used?.dailyBytes ?? 0)} / ${formatBytes(limits.dailyBytes)}`,
      `${formatBytes(live.quotaBytes)} / ${formatBytes(limits.liveBytes)}`,
      `${live.files} / ${limits.liveFiles}`,
      formatBytes(used?.totalBytes ?? 0),
      used?.lastUsedDay ?? 'never',
    ];
  });
  const header = [
    'ID',
    'LABEL',
    'STATUS',
    'CREATED',
    'EXPIRES',
    '24H',
    'STORED',
    'FILES',
    'TOTAL',
    'LAST USED',
  ];
  io.stdout(`${table([header, ...rows])}\nUsage counts can lag the server by up to a minute.\n`);
  return 0;
}

function table(rows: readonly (readonly string[])[]): string {
  const widths =
    rows[0]?.map((_, col) => Math.max(...rows.map((r) => (r[col] ?? '').length))) ?? [];
  return rows
    .map((r) =>
      r
        .map((cell, col) => cell.padEnd(widths[col] ?? 0))
        .join('  ')
        .trimEnd(),
    )
    .join('\n');
}
