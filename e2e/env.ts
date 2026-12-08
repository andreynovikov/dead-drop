/** Shared by playwright.config.ts and the specs: where the e2e servers listen and write. */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

export const MAIN_PORT = 4310;
export const CLOSED_PORT = 4311;
export const CLOSED_URL = `http://127.0.0.1:${CLOSED_PORT}`;

const results = resolve(import.meta.dirname, '..', 'test-results');

/** The upload key e2e/server.ts added for the `main` server. */
export function uploadKey(): string {
  return readFileSync(resolve(results, 'e2e-key-main.txt'), 'utf8').trim();
}

export function serverLogPath(name: 'main' | 'closed'): string {
  return resolve(results, `e2e-${name}.log`);
}

export function dataDirPath(name: 'main' | 'closed'): string {
  return resolve(results, `e2e-data-${name}`);
}
