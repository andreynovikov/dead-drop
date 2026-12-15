/**
 * The operator's details in the page's footer (M17). The `closed` server is started with them
 * (`--operator`, OPERATOR in e2e/env.ts), `main` without.
 */
import type { Page } from '@playwright/test';
import { ar } from '../web/src/ui/i18n/ar.ts';
import { CLOSED_URL, MAIN_URL, OPERATOR } from './env.ts';
import { expect, test } from './fixtures.ts';
import { isolated, openNewDrop } from './helpers.ts';

const footer = (page: Page) => page.locator('footer');

/** How far the page scrolls sideways: 0 when nothing sticks out. */
const sidewaysOverflow = (page: Page): Promise<number> =>
  page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

test.describe('with the operator’s details', () => {
  test.use({ baseURL: CLOSED_URL });

  test('the footer names the operator as text, and links their pages', async ({
    page,
    pageWatch,
  }) => {
    await page.goto('./');
    await expect(page.getByRole('heading', { name: 'Open a drop' })).toBeVisible();
    await expect(footer(page)).toHaveCount(1);
    await expect(footer(page).locator('p')).toHaveText(`Run by ${isolated(OPERATOR.name)}`);
    // The name's markup is characters, not an element.
    await expect(footer(page).locator('b')).toHaveCount(0);
    await expect(footer(page).getByRole('link')).toHaveText([
      'Privacy notice',
      'Imprint',
      'Contact',
    ]);
    for (const [name, href] of [
      ['Privacy notice', OPERATOR.privacyUrl],
      ['Imprint', OPERATOR.imprintUrl],
    ] as const) {
      const link = footer(page).getByRole('link', { name, exact: true });
      await expect(link).toHaveAttribute('href', href);
      await expect(link).toHaveAttribute('target', '_blank');
      await expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    }
    // An email address opens the mail program: no empty tab for it.
    const contact = footer(page).getByRole('link', { name: 'Contact', exact: true });
    await expect(contact).toHaveAttribute('href', OPERATOR.contactUrl);
    await expect(contact).not.toHaveAttribute('target', /./);
    expect(await sidewaysOverflow(page), 'unlock view').toBeLessThanOrEqual(0);
    await pageWatch.screenshot(page, 'operator-unlock');

    // The drop view keeps it.
    await openNewDrop(page);
    await expect(footer(page)).toHaveCount(1);
    await expect(footer(page).locator('p')).toHaveText(`Run by ${isolated(OPERATOR.name)}`);
    expect(await sidewaysOverflow(page), 'drop view').toBeLessThanOrEqual(0);
    await pageWatch.screenshot(page, 'operator-drop');
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.waitForTimeout(250); // the colour transitions
    await pageWatch.screenshot(page, 'operator-drop-dark');
  });

  test('a link opens in a new tab, sends no referrer, and the drop stays open', async ({
    page,
    context,
  }) => {
    const referrers: (string | undefined)[] = [];
    await context.route('https://operator.example/**', (route) => {
      referrers.push(route.request().headers().referer);
      return route.fulfill({
        contentType: 'text/html',
        body: '<!doctype html><title>Privacy notice</title><h1>Privacy notice</h1>',
      });
    });
    await openNewDrop(page);
    const [notice] = await Promise.all([
      context.waitForEvent('page'),
      footer(page).getByRole('link', { name: 'Privacy notice', exact: true }).click(),
    ]);
    await notice.waitForLoadState();
    expect(notice.url()).toBe(OPERATOR.privacyUrl);
    expect(referrers).toEqual([undefined]);
    expect(await notice.evaluate(() => window.opener)).toBeNull();
    await notice.close();
    await expect(page.getByRole('heading', { name: 'Your drop' })).toBeVisible();
  });

  test('a link with another scheme isn’t drawn, even from a config that has one', async ({
    page,
  }) => {
    await page.route('**/api/v1/config', async (route) => {
      const response = await route.fetch();
      const config = await response.json();
      config.operator = {
        ...config.operator,
        privacyUrl: 'javascript:alert(1)',
        imprintUrl: 'http://operator.example/imprint',
      };
      await route.fulfill({ response, json: config });
    });
    await page.goto('./');
    await expect(page.getByRole('heading', { name: 'Open a drop' })).toBeVisible();
    await expect(footer(page).locator('p')).toHaveText(`Run by ${isolated(OPERATOR.name)}`);
    await expect(footer(page).getByRole('link')).toHaveText(['Contact']);
  });

  test('in Arabic, the footer reads right to left and fits', async ({ browser, pageWatch }) => {
    const context = await browser.newContext({ locale: 'ar' });
    const page = await context.newPage();
    pageWatch.watch(page);
    await page.goto('./');
    await expect(page.getByRole('heading', { name: ar.unlockTitle })).toBeVisible();
    await expect(footer(page).locator('p')).toHaveText(ar.operatorRunBy(OPERATOR.name));
    await expect(footer(page).getByRole('link')).toHaveText([
      ar.operatorPrivacy,
      ar.operatorImprint,
      ar.operatorContact,
    ]);
    expect(await footer(page).evaluate((el) => getComputedStyle(el).direction)).toBe('rtl');
    expect(await sidewaysOverflow(page)).toBeLessThanOrEqual(0);
    await pageWatch.screenshot(page, 'operator-ar');
    await pageWatch.closeContext(context);
  });
});

test.describe('without them', () => {
  test.use({ baseURL: MAIN_URL });

  test('there is no footer', async ({ page }) => {
    await page.goto('./');
    await expect(page.getByRole('heading', { name: 'Open a drop' })).toBeVisible();
    await expect(page.locator('#app[data-ready="true"]')).toHaveCount(1);
    await expect(footer(page)).toHaveCount(0);
  });
});
