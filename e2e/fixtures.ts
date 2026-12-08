/**
 * The `test` every spec uses: it fails a test on any console error or uncaught page error, in the
 * default page and in any page passed to `pageWatch.watch()`. A failed HTTP response shows up in
 * the console as "Failed to load resource"; a test that expects one declares its status with
 * `pageWatch.allowStatus()`; a browser's own message for an expected failure is declared with
 * `pageWatch.allowConsole()`. Take screenshots with `pageWatch.screenshot()` (see below).
 */
import { type BrowserContext, test as base, expect, type Page } from '@playwright/test';

export { expect };

export interface PageWatch {
  /** Also watch this page (e.g. one from a second browser context). */
  watch(page: Page): void;
  /** HTTP error statuses this test expects (their console lines are not failures). */
  allowStatus(...statuses: number[]): void;
  /** Console errors this test expects, by pattern: the browser's own words for a failure it causes. */
  allowConsole(...patterns: RegExp[]): void;
  /** A full-page screenshot in the test's output folder, for visual review. */
  screenshot(page: Page, name: string): Promise<void>;
  /** Closes a context the test created (Playwright screenshots its pages first: see below). */
  closeContext(context: BrowserContext): Promise<void>;
}

const HTTP_ERROR = /Failed to load resource: the server responded with a status of (\d{3})/;
const BLOCKED_STYLE =
  /^Refused to apply a stylesheet because its hash, its nonce, or 'unsafe-inline'/;

export const test = base.extend<{ pageWatch: PageWatch }>({
  pageWatch: [
    async ({ page }, use, testInfo) => {
      const problems: string[] = [];
      const allowed = new Set<number>();
      const allowedText: RegExp[] = [];
      // Playwright injects a <style> while it takes a screenshot: caret: 'initial' stops the
      // caret-hiding one, but WebKit always gets `<style>body {}</style>` (to sync animations).
      // Our CSP rightly blocks it, so that one message is ignored while Playwright screenshots:
      // in screenshot(), and in closeContext(), because closing a context makes Playwright take
      // a screenshot of each page for `screenshot: 'only-on-failure'`.
      let screenshotting = false;
      const quietly = async (action: () => Promise<unknown>): Promise<void> => {
        screenshotting = true;
        try {
          await action();
        } finally {
          screenshotting = false;
        }
      };
      const watch = (target: Page): void => {
        target.on('console', (msg) => {
          if (msg.type() !== 'error') return;
          const text = msg.text();
          const status = HTTP_ERROR.exec(text)?.[1];
          if (status && allowed.has(Number(status))) return;
          if (allowedText.some((pattern) => pattern.test(text))) return;
          if (screenshotting && BLOCKED_STYLE.test(text)) return;
          const { url, lineNumber } = msg.location();
          problems.push(`console: ${text}${url ? ` (${url}:${lineNumber})` : ''}`);
        });
        target.on('pageerror', (err) => problems.push(`pageerror: ${err.message}`));
      };
      watch(page);
      await use({
        watch,
        allowStatus: (...statuses) => {
          for (const s of statuses) allowed.add(s);
        },
        allowConsole: (...patterns) => {
          allowedText.push(...patterns);
        },
        screenshot: (target, name) =>
          quietly(() =>
            target.screenshot({
              path: testInfo.outputPath(`${name}.png`),
              fullPage: true,
              caret: 'initial',
            }),
          ),
        closeContext: (context) => quietly(() => context.close()),
      });
      expect(problems, 'console errors and page errors').toEqual([]);
    },
    { auto: true },
  ],
});
