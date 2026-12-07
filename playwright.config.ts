import { defineConfig, devices } from '@playwright/test';

const PORT = 4310;
const baseURL = `http://127.0.0.1:${PORT}`; // loopback = secure context, so WebCrypto is available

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
  webServer: {
    // `npm run test:e2e` builds web/dist first.
    command: 'node server/cli.ts serve',
    url: `${baseURL}/healthz`,
    env: { DD_HOST: '127.0.0.1', DD_PORT: String(PORT), DD_DATA_DIR: 'test-results/e2e-data' },
    reuseExistingServer: false,
    timeout: 30_000,
  },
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
