/**
 * `npm run test:e2e:nginx` (after building the image dead-drop:e2e): the e2e suite, or the part of
 * it that concerns the HTTP path, against the image behind nginx with the shipped configs.
 * Arguments go on to `playwright test`.
 *
 * It makes a self-signed certificate for 127.0.0.1 in test-results/e2e-nginx-tls, which every
 * nginx container serves. Node trusts it through NODE_EXTRA_CA_CERTS (read only at startup, so it
 * must exist before Playwright starts); browsers ignore certificate errors (playwright.config.ts).
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { TLS_DIR } from '../e2e/env.ts';

const root = resolve(import.meta.dirname, '..');

rmSync(TLS_DIR, { recursive: true, force: true });
mkdirSync(TLS_DIR, { recursive: true });
const cert = resolve(TLS_DIR, 'fullchain.pem');
const made = spawnSync(
  'openssl',
  [
    'req',
    '-x509',
    '-newkey',
    'ec',
    '-pkeyopt',
    'ec_paramgen_curve:P-256',
    '-nodes',
    '-days',
    '2',
    '-subj',
    '/CN=127.0.0.1',
    '-addext',
    'subjectAltName=IP:127.0.0.1',
    '-keyout',
    resolve(TLS_DIR, 'privkey.pem'),
    '-out',
    cert,
  ],
  { encoding: 'utf8' },
);
if (made.status !== 0) {
  console.error(`openssl could not make the certificate:\n${made.stderr ?? made.error}`);
  process.exit(1);
}

const result = spawnSync('npx', ['playwright', 'test', ...process.argv.slice(2)], {
  cwd: root,
  stdio: 'inherit',
  env: {
    ...process.env,
    E2E_DOCKER_IMAGE: 'dead-drop:e2e',
    E2E_NGINX: '1',
    NODE_EXTRA_CA_CERTS: cert,
  },
});
process.exit(result.status ?? 1);
