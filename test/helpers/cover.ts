/**
 * Cover mode's test kit (M13, M14): a stand-in page, and the requests the cover page makes, sent
 * raw in the dialect the server speaks, so a test sees each reply's headers (the cookie).
 */
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  type ApiDialect,
  COVER_API,
  COVER_APP_SCRIPT,
  COVER_APP_STYLES,
  COVER_DOWNLOAD_WORKER,
  PLAIN_API,
} from '../../shared/contract.ts';
import { base64urlDecode } from '../../shared/encoding.ts';
import { derivePasswordKeys } from '../../web/src/core/crypto.ts';
import { checkPassword } from '../../web/src/core/password.ts';
import { solvePow } from '../../web/src/core/pow.ts';
import { configOf } from './drops.ts';
import { type RawResponse, rawRequest, type TestServer } from './server.ts';

/** The cover's page, as a stand-in has it: with the settings element the server fills. */
export const COVER_PAGE = '<title>COVER PAGE</title><meta name="settings" content="" />';

/** Stand-ins for web/dist: the app's files, and the cover's in cover/. */
export async function seedPage(dataDir: string): Promise<void> {
  const web = join(dataDir, 'web');
  await mkdir(join(web, 'cover'), { recursive: true });
  const files: Record<string, string> = {
    'index.html': '<title>APP PAGE</title>',
    'app.js': 'export const app = "APP SCRIPT";',
    'styles.css': '/* APP STYLES */',
    'pow-worker.js': '/* APP WORKER */',
    'sw.js': '/* APP DOWNLOAD WORKER */',
    'favicon.svg': '<svg><!-- APP LOGO --></svg>',
    'favicon-open.svg': '<svg><!-- APP LOGO, OPEN --></svg>',
    'favicon-transfer.svg': '<svg><!-- APP LOGO, TRANSFER --></svg>',
    'cover/index.html': COVER_PAGE,
    'cover/compress.js': '/* COVER SCRIPT */',
  };
  for (const [name, text] of Object.entries(files)) await writeFile(join(web, name), text);
}

/** The app's files in cover mode, by the names they are served under there (M14). */
export const COVERED_FILES = [COVER_APP_SCRIPT, COVER_APP_STYLES, COVER_DOWNLOAD_WORKER].map(
  (n) => `/${n}`,
);
/** The app's files by their own names, which nothing answers to in cover mode. */
export const APP_FILES = [
  '/app.js',
  '/styles.css',
  '/pow-worker.js',
  '/sw.js',
  '/favicon.svg',
  '/favicon-open.svg',
  '/favicon-transfer.svg',
];

export const dialectOf = (server: TestServer): ApiDialect =>
  server.services.config.cover ? COVER_API : PLAIN_API;

/** Opens a session as the browser does, with the given headers; returns the raw reply. */
export async function rawSession(
  server: TestServer,
  password: string,
  headers: Record<string, string> = {},
): Promise<RawResponse> {
  const check = checkPassword(password);
  assert.ok(check.ok);
  const config = await configOf(server);
  const { lookupId } = await derivePasswordKeys(check.password, {
    iterations: config.kdf.iterations,
    salt: base64urlDecode(config.kdf.salt),
  });
  const { routes } = dialectOf(server);
  const json = { 'Content-Type': 'application/json', ...headers };
  const challenge = JSON.parse((await rawRequest(server.url, 'POST', routes.pow, json)).body);
  const nonce = await solvePow(challenge.token, challenge.difficulty);
  const body = JSON.stringify({ lookupId, pow: { token: challenge.token, nonce } });
  return rawRequest(server.url, 'POST', routes.session, json, body);
}

/** A key check, raw, as the cover page sends it. */
export function keyCheck(server: TestServer, key: string, headers: Record<string, string> = {}) {
  const { routes, keyHeader } = dialectOf(server);
  return rawRequest(server.url, 'POST', routes.keyCheck, { [keyHeader]: key, ...headers });
}

/** The `name=value` part of the reply's cookie, or undefined if it sets none. */
export function cookieOf(response: RawResponse): string | undefined {
  const set = response.headers['set-cookie'];
  if (set === undefined) return undefined;
  assert.equal(set.length, 1);
  return set[0]?.split(';')[0];
}

/** A GET, with the cookie if one is given. */
export const get = (server: TestServer, path: string, cookie?: string) =>
  rawRequest(server.url, 'GET', path, cookie ? { cookie } : {});
