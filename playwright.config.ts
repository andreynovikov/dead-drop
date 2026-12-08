import { defineConfig, devices } from '@playwright/test';
import { CLOSED_PORT, MAIN_PORT, SUB_BASE_PATH, SUB_PORT } from './e2e/env.ts';

// Loopback is a secure context, so WebCrypto and service workers are available.
const baseURL = `http://127.0.0.1:${MAIN_PORT}`;

/** One server per scenario; e2e/server.ts prepares its data dir and (optionally) an upload key. */
const server = (name: string, port: number, flags = '', basePath = '') => ({
  // `npm run test:e2e` builds web/dist first.
  command: `node e2e/server.ts ${name} ${port} ${flags}`.trim(),
  url: `http://127.0.0.1:${port}${basePath}/healthz`,
  reuseExistingServer: false,
  timeout: 30_000,
  // SIGTERM, not Playwright's default SIGKILL: the server shuts down as in production, and
  // `docker run` passes the signal on, so no container outlives the run.
  gracefulShutdown: { signal: 'SIGTERM' as const, timeout: 20_000 },
});

export default defineConfig({
  testDir: 'e2e',
  outputDir: 'test-results/e2e',
  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  reporter: [['list'], ['html', { open: 'never', outputFolder: 'playwright-report' }]],
  use: {
    baseURL,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  webServer: [
    // Uploads enabled: one key, written to test-results/e2e-key-main.txt.
    server('main', MAIN_PORT, '--with-key'),
    // No keys at all: uploads are closed.
    server('closed', CLOSED_PORT),
    // Under a base path, with its own key (e2e/base-path.spec.ts).
    server('sub', SUB_PORT, `--with-key --base-path=${SUB_BASE_PATH}`, SUB_BASE_PATH),
  ],
  projects: [
    {
      name: 'desktop-chromium',
      use: { ...devices['Desktop Chrome'], viewport: { width: 1366, height: 768 } },
    },
    { name: 'desktop-firefox', use: { ...devices['Desktop Firefox'] } },
    { name: 'mobile-chromium', use: { ...devices['Pixel 7'] } },
    { name: 'mobile-webkit', use: { ...devices['iPhone 14'] } },
  ],
});
