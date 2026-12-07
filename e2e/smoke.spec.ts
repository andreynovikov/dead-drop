import { expect, test } from '@playwright/test';

test('home page renders, runs the app bundle and has no console errors', async ({
  page,
}, testInfo) => {
  const problems: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') problems.push(`console: ${msg.text()}`);
  });
  page.on('pageerror', (err) => problems.push(`pageerror: ${err.message}`));

  await page.goto('/');

  await expect(page).toHaveTitle('Dead Drop');
  await expect(page.getByRole('heading', { level: 1, name: 'Dead Drop' })).toBeVisible();
  // Set by web/src/ui/main.ts: proves the module script ran under our strict CSP.
  await expect(page.locator('#app')).toHaveAttribute('data-ready', 'true');
  // WebCrypto (needed from M1 on) only exists in secure contexts.
  expect(await page.evaluate(() => window.isSecureContext && Boolean(crypto.subtle))).toBe(true);

  // No horizontal overflow on any viewport.
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);

  expect(problems).toEqual([]);
  // caret: 'initial' stops Playwright injecting a <style> (which our CSP rightly blocks in WebKit).
  await page.screenshot({
    path: testInfo.outputPath('home.png'),
    fullPage: true,
    caret: 'initial',
  });
});

test('responses carry the strict CSP', async ({ request }) => {
  const res = await request.get('/');
  expect(res.ok()).toBe(true);
  const csp = res.headers()['content-security-policy'] ?? '';
  expect(csp).toContain("script-src 'self'");
  expect(csp).not.toContain('unsafe-inline');
});
