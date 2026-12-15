/** Shared by playwright.config.ts and the specs: where the e2e servers listen and write. */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * `npm run test:e2e:nginx`: every server runs in the Docker image behind an nginx container with
 * the shipped config, and the browsers reach it over HTTPS (see e2e/server.ts).
 */
export const NGINX = process.env.E2E_NGINX === '1';
const origin = (port: number): string => `${NGINX ? 'https' : 'http'}://127.0.0.1:${port}`;

export const MAIN_PORT = 4310;
export const MAIN_URL = origin(MAIN_PORT);
export const CLOSED_PORT = 4311;
export const CLOSED_URL = origin(CLOSED_PORT);
/** The `sub` server runs under a base path (DD_BASE_PATH), as on a site shared with other apps. */
export const SUB_PORT = 4312;
export const SUB_BASE_PATH = '/tools/dead-drop';
export const SUB_ORIGIN = origin(SUB_PORT);
/** The app's root URL on `sub`, with its trailing slash (Playwright resolves `./` against it). */
export const SUB_URL = `${SUB_ORIGIN}${SUB_BASE_PATH}/`;
/**
 * Only with nginx: the shipped site config as it is, rate limits included (the other servers
 * loosen them, as every test comes from one address), and its port 80 on EDGE_HTTP_PORT.
 */
export const EDGE_PORT = 4313;
export const EDGE_URL = origin(EDGE_PORT);
export const EDGE_HTTP_PORT = 4314;
/**
 * Cover mode (M13, DD_COVER=on): the root serves the image compressor, and the app answers only
 * to the cover cookie. With a key, and a key picture, as `main` has. Behind nginx it gets the
 * shipped site config, as `main` does.
 */
export const COVER_PORT = 4315;
export const COVER_URL = origin(COVER_PORT);

export type ServerName = 'main' | 'closed' | 'sub' | 'edge' | 'cover';

/**
 * The operator's details (M17) that `closed` is started with (`--operator`): a name with markup and
 * right-to-left text in it, which the page must draw as text, and links on a name that never
 * resolves (`.example`), which specs answer with `context.route`.
 */
export const OPERATOR = {
  name: '<b>Müller</b> & شركاء',
  privacyUrl: 'https://operator.example/privacy',
  imprintUrl: 'https://operator.example/imprint',
  contactUrl: 'mailto:office@operator.example',
} as const;

const results = resolve(import.meta.dirname, '..', 'test-results');

/** The upload key e2e/server.ts added for a server started `--with-key` (`main`, `sub`). */
export function uploadKey(name: ServerName = 'main'): string {
  return readFileSync(resolve(results, `e2e-key-${name}.txt`), 'utf8').trim();
}

/**
 * The second key e2e/server.ts added for a server started `--with-key`, drawn as a picture by
 * `keys add --picture` (M12): the PNG's path, and the key it holds.
 */
export function uploadKeyPicture(name: ServerName = 'main'): {
  readonly path: string;
  readonly key: string;
} {
  return {
    path: resolve(results, `e2e-key-${name}.png`),
    key: readFileSync(resolve(results, `e2e-key-${name}-picture.txt`), 'utf8').trim(),
  };
}

export function serverLogPath(name: ServerName): string {
  return resolve(results, `e2e-${name}.log`);
}

/** nginx's output, with `npm run test:e2e:nginx`. */
export function nginxLogPath(name: ServerName): string {
  return resolve(results, `e2e-${name}-nginx.log`);
}

export function dataDirPath(name: ServerName): string {
  return resolve(results, `e2e-data-${name}`);
}

/** The edge server's webroot for Let's Encrypt's checks (deploy/nginx/dead-drop.conf, port 80). */
export function acmeWebrootPath(): string {
  return resolve(results, 'e2e-nginx-edge', 'acme');
}

/** The self-signed certificate nginx serves, which Node trusts through NODE_EXTRA_CA_CERTS. */
export const TLS_DIR = resolve(results, 'e2e-nginx-tls');
