import { createHash, X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { defineConfig, devices } from '@playwright/test';
import {
  CLOSED_PORT,
  CLOSED_URL,
  COVER_PORT,
  COVER_URL,
  EDGE_PORT,
  EDGE_URL,
  MAIN_PORT,
  MAIN_URL,
  NGINX,
  SUB_BASE_PATH,
  SUB_ORIGIN,
  SUB_PORT,
  TLS_DIR,
} from './e2e/env.ts';

// Loopback is a secure context, so WebCrypto and service workers are available. Behind nginx
// (`npm run test:e2e:nginx`) it's HTTPS with a self-signed certificate, which browsers ignore.
const baseURL = MAIN_URL;

/**
 * Chromium registers no service worker from an origin whose certificate it merely ignores, so it
 * gets the certificate's key as one to trust (scripts/e2e-nginx.ts made it before starting us).
 */
const chromium = (): { launchOptions?: { args: string[] } } => {
  if (!NGINX) return {};
  const pem = readFileSync(resolve(TLS_DIR, 'fullchain.pem'));
  const spki = new X509Certificate(pem).publicKey.export({ type: 'spki', format: 'der' });
  const hash = createHash('sha256').update(spki).digest('base64');
  return { launchOptions: { args: [`--ignore-certificate-errors-spki-list=${hash}`] } };
};

/**
 * One server per scenario; e2e/server.ts prepares its data dir and (optionally) an upload key.
 * Ready once `ready` answers: /healthz, but the cover's root in cover mode, where /healthz answers
 * only the machine itself (a container's published port isn't).
 */
const server = (
  name: string,
  port: number,
  origin: string,
  flags = '',
  basePath = '',
  ready = '/healthz',
) => ({
  // `npm run test:e2e` builds web/dist first.
  command: `node e2e/server.ts ${name} ${port} ${flags}`.trim(),
  url: `${origin}${basePath}${ready}`,
  ignoreHTTPSErrors: NGINX,
  reuseExistingServer: false,
  timeout: 30_000,
  // SIGTERM, not Playwright's default SIGKILL: the server shuts down as in production, and
  // `docker run` passes the signal on, so no container outlives the run.
  gracefulShutdown: { signal: 'SIGTERM' as const, timeout: 20_000 },
});

export default defineConfig({
  testDir: 'e2e',
  // After the servers start, before any browser: with Docker, waits for the host's network to settle.
  globalSetup: './e2e/global-setup.ts',
  // e2e/nginx.spec.ts needs nginx in front (npm run test:e2e:nginx).
  testIgnore: NGINX ? [] : ['nginx.spec.ts'],
  outputDir: 'test-results/e2e',
  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  reporter: [['list'], ['html', { open: 'never', outputFolder: 'playwright-report' }]],
  use: {
    baseURL,
    // The specs match English text. Without a pin, Playwright takes the machine's locale (which
    // may be Russian), and the page follows it (M11). e2e/i18n.spec.ts sets others per test.
    locale: 'en-US',
    ignoreHTTPSErrors: NGINX,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  webServer: [
    // Uploads enabled: one key, written to test-results/e2e-key-main.txt.
    server('main', MAIN_PORT, MAIN_URL, '--with-key'),
    // No keys at all: uploads are closed. With the operator's details (e2e/operator.spec.ts).
    server('closed', CLOSED_PORT, CLOSED_URL, '--operator'),
    // Under a base path, with its own key (e2e/base-path.spec.ts).
    server('sub', SUB_PORT, SUB_ORIGIN, `--with-key --base-path=${SUB_BASE_PATH}`, SUB_BASE_PATH),
    // Cover mode (M13): the image compressor at the root, with a key (e2e/cover.spec.ts).
    server('cover', COVER_PORT, COVER_URL, '--with-key --cover', '', '/'),
    // Behind nginx only: the shipped site config, rate limits and all (e2e/nginx.spec.ts).
    ...(NGINX ? [server('edge', EDGE_PORT, EDGE_URL, '--with-key')] : []),
  ],
  projects: [
    {
      name: 'desktop-chromium',
      use: { ...devices['Desktop Chrome'], viewport: { width: 1366, height: 768 }, ...chromium() },
    },
    { name: 'desktop-firefox', use: { ...devices['Desktop Firefox'] } },
    { name: 'mobile-chromium', use: { ...devices['Pixel 7'], ...chromium() } },
    { name: 'mobile-webkit', use: { ...devices['iPhone 14'] } },
  ],
});
