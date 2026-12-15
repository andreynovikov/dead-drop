/**
 * scripts/smoke-uploads.ts against a test server: 20 clients upload at once into one drop, with a
 * key whose live quota fits exactly 10 of the files. Exactly 10 publish, the other 10 are refused
 * with QUOTA_KEY_LIVE, and nothing beyond the quota is ever stored. Every request names its client
 * (`X-Real-IP`), the first one too: behind a proxy, one without it would use up the server's warning
 * that the proxy sends none. (M8 runs the same script against the Docker container.) With --cover
 * (M16), the same against an instance in cover mode: the cover's paths only, the config from its
 * page, and a run that stops before any upload when the page's settings can't be read.
 */
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { smokeProblems, smokeUploads } from '../../scripts/smoke-uploads.ts';
import { API_PREFIX, COVER_ROUTES, COVER_SETTINGS_META } from '../../shared/contract.ts';
import type { Fetch } from '../../web/src/core/api.ts';
import { addKeyWithCli } from '../helpers/cli.ts';
import { seedPage } from '../helpers/cover.ts';
import { startTestServer, type TestServer } from '../helpers/server.ts';

describe('smoke run: 20 parallel uploads', () => {
  test('stay within the key’s live quota, and the drop holds exactly what was published', async () => {
    let key = '';
    const server = await startTestServer({
      setup: async (dir) => {
        key = (await addKeyWithCli(dir, 'smoke', '--live', '10MB')).key;
      },
    });
    try {
      let peak = 0;
      let unnamed = 0;
      const report = await smokeUploads({
        baseUrl: server.url,
        key,
        uploads: 20,
        size: 1_000_000,
        // Watch the server's own accounting while the uploads run.
        fetch: async (input, init) => {
          peak = Math.max(peak, server.services.store.totals().bytes);
          if (!new Headers(init?.headers).has('x-real-ip')) unnamed++;
          return fetch(input, init);
        },
      });
      assert.deepEqual(
        smokeProblems(report, { uploads: 20, size: 1_000_000, expectPublished: 10 }),
        [],
      );
      assert.deepEqual(report.refused, { QUOTA_KEY_LIVE: 10 });
      assert.ok(peak <= 10_000_000, `stored ${peak} bytes at the peak`);
      assert.equal(unnamed, 0, `${unnamed} requests without X-Real-IP`);
      // The run cleans up after itself.
      assert.equal(server.services.store.totals().bytes, 0);
    } finally {
      await server.close();
    }
  });
});

describe('smoke run in cover mode (--cover)', () => {
  let server: TestServer;
  let key = '';
  before(async () => {
    server = await startTestServer({
      env: { DD_COVER: 'on' },
      setup: async (dir) => {
        await seedPage(dir);
        key = (await addKeyWithCli(dir, 'smoke', '--live', '10MB')).key;
      },
    });
  });
  after(() => server.close());

  interface Sent {
    readonly method: string;
    readonly path: string;
    readonly named: boolean;
  }
  /** A fetch that records every request, and can hand the script another cover page. */
  function recording(page?: (html: string) => string): { fetch: Fetch; sent: Sent[] } {
    const sent: Sent[] = [];
    const fetchFn: Fetch = async (input, init) => {
      const path = new URL(String(input)).pathname;
      sent.push({
        method: init?.method ?? 'GET',
        path,
        named: new Headers(init?.headers).has('x-real-ip'),
      });
      const res = await fetch(input, init);
      if (path !== '/' || page === undefined) return res;
      return new Response(page(await res.text()), { status: res.status, headers: res.headers });
    };
    return { fetch: fetchFn, sent };
  }

  test("speaks the cover's API only, with the config from its page, within the quota", async () => {
    const { fetch: fetchFn, sent } = recording();
    const report = await smokeUploads({
      baseUrl: server.url,
      key,
      uploads: 20,
      size: 1_000_000,
      cover: true,
      fetch: fetchFn,
    });
    assert.equal(report.mode, 'cover');
    assert.deepEqual(
      smokeProblems(report, { uploads: 20, size: 1_000_000, expectPublished: 10 }),
      [],
    );
    assert.deepEqual(report.refused, { QUOTA_KEY_LIVE: 10 });
    assert.equal(sent[0]?.path, '/', "the cover's page first: it carries the config");
    assert.deepEqual(
      sent.filter((r) => r.path.startsWith(`${API_PREFIX}/`) || r.path.startsWith('/api/')),
      [],
    );
    const paths = new Set(sent.map((r) => r.path));
    for (const route of [COVER_ROUTES.pow, COVER_ROUTES.session, COVER_ROUTES.uploads]) {
      assert.ok(paths.has(route), route);
    }
    assert.ok(
      [...paths].some((p) => /^\/images\/[^/]+\/\d+$/.test(p)),
      'chunks to /images/…',
    );
    assert.equal(sent.filter((r) => !r.named).length, 0, 'every request names its client');
    assert.equal(server.services.store.totals().bytes, 0, 'the run cleans up after itself');
  });

  test('without --cover, the run stops at the config and says to add it', async () => {
    const { fetch: fetchFn, sent } = recording();
    await assert.rejects(
      smokeUploads({ baseUrl: server.url, key, uploads: 2, size: 1000, fetch: fetchFn }),
      /answers 404 for the config: if it runs in cover mode \(DD_COVER=on\), add --cover/,
    );
    assert.deepEqual(
      sent.map((r) => r.path),
      [`${API_PREFIX}/config`],
    );
  });

  test("a page whose settings can't be read stops the run before any upload", async () => {
    const element = new RegExp(`<meta name="${COVER_SETTINGS_META}" content="[^"]*" />`);
    const pages: [string, (html: string) => string, RegExp][] = [
      ['missing', (html) => html.replace(element, ''), /holds 0 settings elements, not one/],
      ['doubled', (html) => html.replace(element, (m) => m + m), /holds 2 settings elements/],
      [
        'unreadable',
        (html) => html.replace(element, `<meta name="${COVER_SETTINGS_META}" content="e30" />`),
        /can't be read as the page reads them/,
      ],
      [
        'not base64url',
        (html) => html.replace(element, `<meta name="${COVER_SETTINGS_META}" content="!!" />`),
        /can't be read/,
      ],
    ];
    for (const [name, page, why] of pages) {
      const { fetch: fetchFn, sent } = recording(page);
      await assert.rejects(
        smokeUploads({
          baseUrl: server.url,
          key,
          uploads: 2,
          size: 1000,
          cover: true,
          fetch: fetchFn,
        }),
        why,
        name,
      );
      assert.deepEqual(
        sent.map((r) => r.path),
        ['/'],
        name,
      );
    }
  });
});
