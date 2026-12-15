/**
 * The page check (M15, scripts/check-page.ts) against the e2e servers, in each e2e mode: what they
 * serve is the page in web/dist, by the lists built from it, so in the docker and nginx modes the
 * image's page is the checkout's, and in the bundle mode the single file's. And every file a
 * browser loads in an exchange is one the lists name: a file the page newly loads can't go
 * unchecked. (In cover mode, e2e/cover.spec.ts holds an exchange to the same names.)
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { BrowserContext, Request } from '@playwright/test';
import {
  checkPage,
  LIST_NAMES,
  type Mode,
  networkRequests,
  PAGE_FILES,
} from '../scripts/check-page.ts';
import { pageLists } from '../scripts/page-lists.ts';
import { API_PREFIX } from '../shared/contract.ts';
import {
  COVER_URL,
  MAIN_URL,
  NGINX,
  type ServerName,
  SUB_BASE_PATH,
  SUB_URL,
  TLS_DIR,
  uploadKey,
} from './env.ts';
import { expect, test } from './fixtures.ts';
import { bytes, download, enterKey, openDrop, openNewDrop, sha256, upload } from './helpers.ts';

const WEB_DIST = resolve(import.meta.dirname, '../web/dist');

/** The tool's report and exit status for `url`, with the list of `mode` built from web/dist. */
async function pageCheck(
  url: string,
  mode: Mode,
  cookie?: string,
): Promise<{ readonly code: number; readonly report: string }> {
  const lists = await pageLists(WEB_DIST);
  const net = networkRequests(NGINX ? { ca: readFileSync(resolve(TLS_DIR, 'fullchain.pem')) } : {});
  const lines: string[] = [];
  try {
    const code = await checkPage({
      url,
      list: { text: lists[mode], name: LIST_NAMES[mode] },
      ...(cookie !== undefined && { cookie }),
      request: net.request,
      print: (line) => lines.push(line),
    });
    return { code, report: lines.join('\n') };
  } finally {
    net.close();
  }
}

test.describe('the tool', () => {
  // It sends the same requests whatever the browser: once per run is enough.
  test.skip(
    ({ browserName, isMobile }) => browserName !== 'chromium' || isMobile,
    'the tool is no browser',
  );

  test('passes the page at the root', async () => {
    const { code, report } = await pageCheck(`${MAIN_URL}/`, 'page');
    expect(code, report).toBe(0);
    expect(report).not.toMatch(/^(FAIL|warn|skip)/m);
  });

  test('passes the page under a base path, with the redirect to it', async () => {
    const { code, report } = await pageCheck(SUB_URL.slice(0, -1), 'page');
    expect(code, report).toBe(0);
    expect(report).toContain(`ok    ${SUB_BASE_PATH} → ${SUB_BASE_PATH}/`);
    expect(report).not.toMatch(/^(FAIL|warn|skip)/m);
  });

  test("passes the cover, the app's own files with the cover cookie", async ({ request }) => {
    const check = await request.post(`${COVER_URL}/account`, {
      headers: { 'x-api-key': uploadKey('cover') },
    });
    expect(check.status()).toBe(200);
    const cookie = check.headers()['set-cookie']?.split(';')[0];
    expect(cookie).toMatch(/^(__Host-)?sid=/);
    const { code, report } = await pageCheck(`${COVER_URL}/`, 'cover', cookie);
    expect(code, report).toBe(0);
    expect(report).not.toMatch(/^(FAIL|warn|skip)/m);
  });

  test('fails a page that is not the list’s', async () => {
    const { code, report } = await pageCheck(`${COVER_URL}/`, 'page');
    expect(code, report).toBe(1);
  });
});

/** Every request a context's pages and workers send from now on. */
function recordTraffic(context: BrowserContext): Request[] {
  const requests: Request[] = [];
  context.on('request', (request) => requests.push(request));
  return requests;
}

/**
 * The same-origin files the browser got (2xx or 304) that are neither the API nor a download, by
 * their paths under the app's root `root`: '' for the root itself.
 */
async function filesLoaded(requests: readonly Request[], root: string): Promise<Set<string>> {
  const files = new Set<string>();
  for (const request of requests) {
    const url = request.url();
    if (!url.startsWith(root)) continue;
    const path = url.slice(root.length).split(/[?#]/)[0] ?? '';
    if (path.startsWith(`${API_PREFIX.slice(1)}/`) || path.startsWith('_download/')) continue;
    const status = (await request.response())?.status() ?? 0;
    if ((status >= 200 && status < 300) || status === 304) files.add(path);
  }
  return files;
}

for (const [server, root] of [
  ['main', `${MAIN_URL}/`],
  ['sub', SUB_URL],
] as [ServerName, string][]) {
  test.describe(`an exchange on ${server}`, () => {
    test.use({ baseURL: root });

    test('loads no file the page list leaves out', async ({ page, browser, pageWatch }) => {
      test.setTimeout(120_000);
      const sent = recordTraffic(page.context());
      const password = await openNewDrop(page);
      await enterKey(page, uploadKey(server));
      const file = {
        name: 'listed.bin',
        mimeType: 'application/octet-stream',
        buffer: bytes(70_000, 31),
      };
      await upload(page, [file], { burn: false });

      const context = await browser.newContext({ baseURL: root });
      const received = recordTraffic(context);
      const other = await context.newPage();
      pageWatch.watch(other);
      await openDrop(other, password);
      const got = await download(other, file.name);
      expect(sha256(got.bytes)).toBe(sha256(file.buffer));

      const listed = new Set(PAGE_FILES.map((f) => f.name));
      const loaded = await filesLoaded([...sent, ...received], root);
      const unlisted = [...loaded].filter((path) => !listed.has(path === '' ? 'index.html' : path));
      expect(unlisted).toEqual([]);
      // What the page can't work without, in every browser.
      for (const name of ['', 'app.js', 'styles.css', 'pow-worker.js']) {
        expect([...loaded], name).toContain(name);
      }
      await pageWatch.closeContext(context);
    });
  });
}
