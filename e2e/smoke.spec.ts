import { expect, test } from './fixtures.ts';

test('home page renders and runs the app bundle (no console errors: see fixtures.ts)', async ({
  page,
  pageWatch,
}) => {
  await page.goto('/');

  await expect(page).toHaveTitle('Dead Drop');
  await expect(page.getByRole('heading', { level: 1, name: 'Dead Drop' })).toBeVisible();
  // Set by web/src/ui/main.ts once the config loaded: the module script ran under our strict CSP.
  await expect(page.locator('#app')).toHaveAttribute('data-ready', 'true');
  await expect(page.getByRole('heading', { name: 'Open a drop' })).toBeVisible();
  // WebCrypto only exists in secure contexts.
  expect(await page.evaluate(() => window.isSecureContext && Boolean(crypto.subtle))).toBe(true);

  // No horizontal overflow on any viewport.
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);
  await pageWatch.screenshot(page, 'home');
});

test('responses carry the strict CSP', async ({ request }) => {
  const res = await request.get('/');
  expect(res.ok()).toBe(true);
  const csp = res.headers()['content-security-policy'] ?? '';
  expect(csp).toContain("script-src 'self'");
  expect(csp).not.toContain('unsafe-inline');
});
