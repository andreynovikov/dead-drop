/**
 * The shipped nginx configs agree with the app and the install guide: every upstream that keeps
 * connections alive closes idle ones before the app does, so nginx never sends a request on a
 * connection the app has just closed (a 502 that nginx can't retry for an upload); and the
 * site's port-80 block lets certificate renewals through; the API's cap on requests in progress
 * per address leaves a page room for all its transfers; and no request leaves the visitor's address
 * in a log.
 */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { KEEP_ALIVE_TIMEOUT_MS } from '../../../server/http/server.ts';
import { CHUNK_REQUESTS_AT_ONCE } from '../../../shared/contract.ts';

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

const API_VARIANTS = [
  { http: 'deploy/nginx/dead-drop.conf', api: 'deploy/nginx/dead-drop.conf' },
  {
    http: 'deploy/nginx/dead-drop-path.http.conf',
    api: 'deploy/nginx/dead-drop-path.locations.conf',
  },
];

for (const { http, api } of API_VARIANTS) {
  test(`${api}: the API caps requests in progress per address, with the app's 429 reply`, async () => {
    const zone = /^limit_conn_zone \$binary_remote_addr zone=(\w+):\w+;$/m.exec(
      withoutComments(await read(http)),
    )?.[1];
    assert.ok(zone, `no limit_conn_zone in ${http}`);
    const location = /location [^{]*\/api\/ \{([^}]*)\}/.exec(
      withoutComments(await read(api)),
    )?.[1];
    assert.ok(location, 'no API location');
    const cap = Number(new RegExp(`^\\s*limit_conn ${zone} (\\d+);$`, 'm').exec(location)?.[1]);
    // A page's chunk transfers, plus its other requests, plus a few more people behind one address.
    assert.ok(cap >= 2 * CHUNK_REQUESTS_AT_ONCE, `limit_conn ${cap} is too tight`);
    assert.match(location, /^\s*limit_conn_status 429;$/m);
    assert.match(location, /^\s*error_page 429 = @\w+;$/m);
  });
}

/** Each `location … { … }` block (the shipped ones have no nested blocks). */
function locationBlocks(text: string): string[] {
  return [...text.matchAll(/^location [^{]*\{[^}]*\}/gm)].map((match) => match[0]);
}

const QUIET = [
  { path: 'deploy/nginx/dead-drop.conf', blocks: serverBlocks, kind: 'server block' },
  { path: 'deploy/nginx/dead-drop-path.locations.conf', blocks: locationBlocks, kind: 'location' },
];

for (const { path, blocks, kind } of QUIET) {
  test(`${path}: every ${kind} logs no access, and errors only at crit (no visitor's address)`, async () => {
    const found = blocks(withoutComments(await read(path)));
    assert.ok(found.length > 0, `no ${kind}`);
    for (const block of found) {
      const name = block.slice(0, block.indexOf('{')).trim();
      assert.match(block, /^\s*access_log off;$/m, `${name}: access_log off`);
      // nginx logs its own refusals (429s, 413s, missing files) at `error`, naming the client.
      assert.match(block, /^\s*error_log \S+ crit;$/m, `${name}: error_log … crit`);
    }
  });
}
