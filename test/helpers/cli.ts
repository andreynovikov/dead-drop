import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  KEYS_FILE,
  type KeyRecord,
  type KeysFile,
  parseKeysFile,
} from '../../server/domain/keys.ts';
import { runKeysCommand } from '../../server/keys-cli.ts';

export interface CliResult {
  readonly code: number;
  readonly stdout: string;
  /** stdout as bytes (a key picture). */
  readonly stdoutBytes: Buffer;
  readonly stderr: string;
}

/** Runs `dead-drop keys …` in-process against `dataDir`. */
export async function runKeys(
  dataDir: string,
  args: readonly string[],
  options: {
    readonly now?: number;
    readonly env?: Record<string, string>;
    /** The user the CLI believes it runs as. */
    readonly uid?: number;
    /** stdout is a terminal. */
    readonly terminal?: boolean;
  } = {},
): Promise<CliResult> {
  const stdout: Buffer[] = [];
  let stderr = '';
  const now = options.now ?? Date.now();
  const code = await runKeysCommand(args, {
    env: { DD_DATA_DIR: dataDir, ...options.env },
    stdout: (data) => {
      stdout.push(Buffer.from(data));
    },
    stderr: (text) => {
      stderr += text;
    },
    now: () => now,
    ...(options.uid !== undefined && { uid: () => options.uid }),
    ...(options.terminal !== undefined && { stdoutIsTerminal: options.terminal }),
  });
  const bytes = Buffer.concat(stdout);
  return { code, stdout: bytes.toString('utf8'), stdoutBytes: bytes, stderr };
}

/** Adds a key and returns it with its record (fails the test on any CLI error). */
export async function addKeyWithCli(
  dataDir: string,
  label: string,
  ...options: string[]
): Promise<{ readonly key: string; readonly record: KeyRecord }> {
  const result = await runKeys(dataDir, ['add', label, ...options]);
  if (result.code !== 0) throw new Error(`keys add failed: ${result.stderr}`);
  const record = (await readKeys(dataDir)).keys.find((k) => k.label === label && !k.revokedAt);
  if (!record) throw new Error('added key not found');
  return { key: result.stdout.trim(), record };
}

export async function readKeys(dataDir: string): Promise<KeysFile> {
  return parseKeysFile(JSON.parse(await readFile(join(dataDir, KEYS_FILE), 'utf8')));
}
