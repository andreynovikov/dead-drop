/**
 * The shipped nginx configs agree with the app and the install guide: every upstream that keeps
 * connections alive closes idle ones before the app does, so nginx never sends a request on a
 * connection the app has just closed (a 502 that nginx can't retry for an upload); and the
 * site's port-80 block lets certificate renewals through.
 */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { KEEP_ALIVE_TIMEOUT_MS } from '../../../server/http/server.ts';

const CONFIGS = ['deploy/nginx/dead-drop.conf', 'deploy/nginx/dead-drop-path.http.conf'];
const read = (path: string) => readFile(new URL(`../../../${path}`, import.meta.url), 'utf8');
const withoutComments = (text: string) => text.replace(/#.*$/gm, '');
const UNIT_MS: Readonly<Record<string, number>> = { ms: 1, s: 1000, m: 60_000 };

/** An nginx time such as `4s`, `500ms` or `1m` (no unit: seconds), in milliseconds. */
function nginxMs(value: string): number {
  const match = /^(\d+)(ms|s|m)?$/.exec(value);
  assert.ok(match?.[1], `unexpected nginx time ${value}`);
  return Number(match[1]) * (UNIT_MS[match[2] ?? 's'] ?? Number.NaN);
}

for (const path of CONFIGS) {
  test(`${path}: idle upstream connections close before the app's do`, async () => {
    const text = withoutComments(await read(path));
    const upstreams = [...text.matchAll(/^upstream\s+\S+\s*\{([^}]*)\}/gm)];
    assert.ok(upstreams.length > 0, 'no upstream block');
    for (const [, body = ''] of upstreams) {
      const lines = body
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean);
      if (!lines.some((line) => /^keepalive\s+\d+;$/.test(line))) continue;
      const timeout = lines
        .map((line) => /^keepalive_timeout\s+(\S+);$/.exec(line)?.[1])
        .find(Boolean);
      assert.ok(timeout, 'keepalive without keepalive_timeout: nginx keeps idle connections 60 s');
      assert.ok(
        nginxMs(timeout) < KEEP_ALIVE_TIMEOUT_MS,
        `keepalive_timeout ${timeout} must be under the app's ${KEEP_ALIVE_TIMEOUT_MS} ms`,
      );
    }
  });
}

/** Each top-level `server { … }` block, nested blocks included. */
function serverBlocks(text: string): string[] {
  const blocks: string[] = [];
  for (const match of text.matchAll(/^server\s*\{/gm)) {
    let depth = 0;
    for (let i = match.index + match[0].length - 1; i < text.length; i++) {
      if (text[i] === '{') depth++;
      else if (text[i] === '}' && --depth === 0) {
        blocks.push(text.slice(match.index, i + 1));
        break;
      }
    }
  }
  return blocks;
}

test("dead-drop.conf: port 80 answers Let's Encrypt from the guide's webroot, and redirects the rest", async () => {
  const webroot = /certbot certonly --webroot -w (\S+)/.exec(await read('docs/INSTALL.md'))?.[1];
  assert.ok(webroot, 'docs/INSTALL.md §6.2 names no webroot');
  const site = withoutComments(await read('deploy/nginx/dead-drop.conf'));
  const [plain, ...others] = serverBlocks(site).filter((block) => /^\s*listen 80;$/m.test(block));
  assert.ok(plain, 'no port-80 server block');
  assert.equal(others.length, 0);
  assert.ok(
    plain.includes(`location /.well-known/acme-challenge/ { root ${webroot}; }`),
    'challenges must be served from the webroot',
  );
  assert.match(plain, /location \/ \{ return 301 https:\/\/\$host\$request_uri; \}/);
  // A `return` at server level runs before any location is chosen: it would redirect the
  // challenges too.
  const serverLevel = plain.slice(plain.indexOf('{') + 1).replace(/location[^{]*\{[^}]*\}/g, '');
  assert.doesNotMatch(serverLevel, /\breturn\b/);
});
