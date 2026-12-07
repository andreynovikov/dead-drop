import { resolve } from 'node:path';

/** Runtime configuration, read once from `DD_*` environment variables. Grows in M2. */
export interface Config {
  readonly host: string;
  readonly port: number;
  readonly dataDir: string;
  readonly webDir: string;
}

export type Env = Readonly<Record<string, string | undefined>>;

export class ConfigError extends Error {
  override readonly name = 'ConfigError';
}

const projectRoot = resolve(import.meta.dirname, '..');

export function loadConfig(env: Env = process.env): Config {
  return {
    host: env.DD_HOST ?? '127.0.0.1',
    port: parsePort(env.DD_PORT ?? '8080'),
    dataDir: resolve(projectRoot, env.DD_DATA_DIR ?? 'data'),
    webDir: resolve(projectRoot, env.DD_WEB_DIR ?? 'web/dist'),
  };
}

/** Accepts 0 (ephemeral, used by tests) through 65535. */
export function parsePort(raw: string): number {
  if (!/^\d{1,5}$/.test(raw)) {
    throw new ConfigError(`DD_PORT must be an integer between 0 and 65535, got "${raw}"`);
  }
  const port = Number(raw);
  if (port > 65535) {
    throw new ConfigError(`DD_PORT must be an integer between 0 and 65535, got "${raw}"`);
  }
  return port;
}
