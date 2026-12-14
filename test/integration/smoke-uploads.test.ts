/**
 * scripts/smoke-uploads.ts against a test server: 20 clients upload at once into one drop, with a
 * key whose live quota fits exactly 10 of the files. Exactly 10 publish, the other 10 are refused
 * with QUOTA_KEY_LIVE, and nothing beyond the quota is ever stored. Every request names its client
 * (`X-Real-IP`), the first one too: behind a proxy, one without it would use up the server's warning
 * that the proxy sends none. (M8 runs the same script against the Docker container.)
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { smokeProblems, smokeUploads } from '../../scripts/smoke-uploads.ts';
import { addKeyWithCli } from '../helpers/cli.ts';
import { startTestServer } from '../helpers/server.ts';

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
