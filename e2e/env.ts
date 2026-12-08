/** Shared by playwright.config.ts and the specs: where the e2e servers listen and write. */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

export const MAIN_PORT = 4310;
export const CLOSED_PORT = 4311;
export const CLOSED_URL = `http://127.0.0.1:${CLOSED_PORT}`;
/** The `sub` server runs under a base path (DD_BASE_PATH), as on a site shared with other apps. */
export const SUB_PORT = 4312;
export const SUB_BASE_PATH = '/tools/dead-drop';
/** The app's root URL on `sub`, with its trailing slash (Playwright resolves `./` against it). */
export const SUB_URL = `http://127.0.0.1:${SUB_PORT}${SUB_BASE_PATH}/`;

export type ServerName = 'main' | 'closed' | 'sub';

const results = resolve(import.meta.dirname, '..', 'test-results');

/** The upload key e2e/server.ts added for a server started `--with-key` (`main`, `sub`). */
export function uploadKey(name: ServerName = 'main'): string {
  return readFileSync(resolve(results, `e2e-key-${name}.txt`), 'utf8').trim();
}

export function serverLogPath(name: ServerName): string {
  return resolve(results, `e2e-${name}.log`);
}

export function dataDirPath(name: ServerName): string {
  return resolve(results, `e2e-data-${name}`);
}
