/**
 * The shipped nginx configs agree with the app and the install guide: every upstream that keeps
 * connections alive closes idle ones before the app does, so nginx never sends a request on a
 * connection the app has just closed (a 502 that nginx can't retry for an upload); and the
 * site's port-80 block lets certificate renewals through; the API's cap on requests in progress
 * per address leaves a page room for all its transfers; chunk transfers have a rate limit of their
 * own, and a refusal asks the page to wait no longer than it waits by itself (review L13); and no
 * request leaves the visitor's address in a log. The site config serves cover mode unchanged: its
 * API location takes cover mode's paths too (M14), and nothing else at the root.
 */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { KEEP_ALIVE_TIMEOUT_MS } from '../../../server/http/server.ts';
import {
  type ApiRoutes,
  CHUNK_REQUESTS_AT_ONCE,
  CHUNK_SIZE,
  COVER_APP_SCRIPT,
  COVER_APP_STYLES,
  COVER_DOWNLOAD_SCOPE,
  COVER_DOWNLOAD_WORKER,
  COVER_ROUTES,
  ROUTES,
} from '../../../shared/contract.ts';
import { RATE_LIMIT_WAIT_MAX_SECONDS } from '../../../web/src/core/retry.ts';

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

/** Each block whose first line matches `opening` (which ends at its `{`), nested blocks included. */
function blocks(text: string, opening: RegExp): string[] {
  const found: string[] = [];
  for (const match of text.matchAll(opening)) {
    let depth = 0;
    for (let i = match.index + match[0].length - 1; i < text.length; i++) {
      if (text[i] === '{') depth++;
      else if (text[i] === '}' && --depth === 0) {
        found.push(text.slice(match.index, i + 1));
        break;
      }
    }
  }
  return found;
}

/** Each top-level `server { … }` block. */
const serverBlocks = (text: string) => blocks(text, /^server\s*\{/gm);

/** A block's own directives: its body without the blocks nested in it. */
function ownBody(block: string): string {
  let body = block.slice(block.indexOf('{') + 1, block.lastIndexOf('}'));
  for (const nested of blocks(body, /^\s*location [^{]*\{/gm)) body = body.replace(nested, '');
  return body;
}

/**
 * The API's location in `text`: `location ~ ^/(api|queue|…)(/|$) { … }` in the site's config, or
 * `location ^~ /drop/api/ { … }` (the chunk location nested in it names the API too).
 */
function apiLocation(text: string): string {
  const [location, ...others] = blocks(text, /^\s*location [^@{]*\bapi\b[^{]*\{/gm);
  assert.ok(location, 'no API location');
  for (const other of others) assert.ok(location.includes(other), 'a second API location');
  return location;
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

/** The site's config serves cover mode too; the path configs can't (it needs the site's root). */
const API_VARIANTS = [
  {
    http: 'deploy/nginx/dead-drop.conf',
    api: 'deploy/nginx/dead-drop.conf',
    base: '',
    dialects: [ROUTES, COVER_ROUTES] as ApiRoutes[],
  },
  {
    http: 'deploy/nginx/dead-drop-path.http.conf',
    api: 'deploy/nginx/dead-drop-path.locations.conf',
    base: '/drop',
    dialects: [ROUTES] as ApiRoutes[],
  },
];

for (const { http, api } of API_VARIANTS) {
  test(`${api}: the API caps requests in progress per address, with the app's 429 reply`, async () => {
    const zone = /^limit_conn_zone \$binary_remote_addr zone=(\w+):\w+;$/m.exec(
      withoutComments(await read(http)),
    )?.[1];
    assert.ok(zone, `no limit_conn_zone in ${http}`);
    const location = ownBody(apiLocation(withoutComments(await read(api))));
    const cap = Number(new RegExp(`^\\s*limit_conn ${zone} (\\d+);$`, 'm').exec(location)?.[1]);
    // A page's chunk transfers, plus its other requests, plus a few more people behind one address.
    assert.ok(cap >= 2 * CHUNK_REQUESTS_AT_ONCE, `limit_conn ${cap} is too tight`);
    assert.match(location, /^\s*limit_conn_status 429;$/m);
    assert.match(location, /^\s*error_page 429 = @\w+;$/m);
  });
}

/** Each top-level `location … { … }` block (what is nested in one inherits its logs). */
const locationBlocks = (text: string) => blocks(text, /^location [^{]*\{/gm);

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
    // Nor anywhere else, nested blocks included.
    const text = withoutComments(await read(path));
    for (const [line] of text.matchAll(/^\s*(access|error)_log .*$/gm)) {
      assert.match(line, /^\s*(access_log off|error_log \S+ crit);$/, line.trim());
    }
  });
}

/** `limit_req_zone`s by name, with their rates in requests a second. */
function rateZones(text: string): Map<string, number> {
  const zones = new Map<string, number>();
  for (const [, name = '', rate, unit] of text.matchAll(
    /^limit_req_zone \S+ zone=(\w+):\w+ rate=(\d+)r\/(s|m);$/gm,
  )) {
    zones.set(name, Number(rate) / (unit === 'm' ? 60 : 1));
  }
  return zones;
}

/** The `limit_req` zones a block names at its own level. */
const limitedBy = (body: string) =>
  [...body.matchAll(/^\s*limit_req zone=(\w+) burst=\d+ nodelay;$/gm)].map((match) => match[1]);

const ID = 'A'.repeat(22);

/** Every path of a route table, chunks apart from the rest. */
function pathsOf(routes: ApiRoutes): { chunks: string[]; others: string[] } {
  return {
    chunks: [routes.uploadChunk(ID, 0), routes.uploadChunk(ID, 12), routes.fileChunk(ID, 3)],
    others: [
      routes.uploads,
      routes.upload(ID),
      routes.uploadComplete(ID),
      routes.files,
      routes.file(ID),
      routes.fileClaim(ID),
      routes.pow,
      routes.session,
      routes.keyCheck,
    ],
  };
}

/** The pattern of a `location ~ … {` block. */
const locationPattern = (block: string) =>
  new RegExp(/location ~ (\S+) \{/.exec(block)?.[1] ?? 'no pattern');

test('dead-drop.conf: the API location takes both route tables, and no file of the page', async () => {
  const location = apiLocation(withoutComments(await read('deploy/nginx/dead-drop.conf')));
  const pattern = locationPattern(location);
  for (const routes of [ROUTES, COVER_ROUTES]) {
    const { chunks, others } = pathsOf(routes);
    for (const path of [...chunks, ...others]) assert.match(path, pattern);
  }
  assert.match(ROUTES.config, pattern);
  // In cover mode the cover's files, the app's under their cover names, and the download URLs
  // (which the download worker answers) share the root with the API.
  for (const file of [
    '/',
    '/index.html',
    '/compress.js',
    '/compress.css',
    '/icon.svg',
    '/worker.js',
    `/${COVER_APP_SCRIPT}`,
    `/${COVER_APP_STYLES}`,
    `/${COVER_DOWNLOAD_WORKER}`,
    `/${COVER_DOWNLOAD_SCOPE}${ID}`,
    '/app.js',
    '/healthz',
  ]) {
    assert.doesNotMatch(file, pattern, file);
  }
});

for (const { http, api, base, dialects } of API_VARIANTS) {
  test(`${api}: chunk transfers have a zone of their own, fast enough for a gigabit link`, async () => {
    const zones = rateZones(withoutComments(await read(http)));
    const location = apiLocation(withoutComments(await read(api)));
    const inside = location.slice(location.indexOf('{') + 1);
    const [chunks, ...others] = blocks(inside, /^\s+location ~ \S+ \{/gm);
    assert.ok(chunks, 'no chunk location inside the API location');
    assert.equal(others.length, 0);

    const pattern = locationPattern(chunks);
    for (const routes of dialects) {
      const paths = pathsOf(routes);
      for (const path of paths.chunks) assert.match(base + path, pattern);
      const notChunks = [
        ...paths.others,
        `${routes.fileChunk(ID, 3)}/x`,
        routes.fileChunk(ID, 3).replace(/3(\.png)?$/, 'x$1'),
        routes.uploadChunk(ID, 3).replace(/3$/, 'x'),
      ];
      for (const path of notChunks) assert.doesNotMatch(base + path, pattern, path);
    }
    assert.doesNotMatch(base + ROUTES.config, pattern);

    // A level with a limit_req of its own inherits none of the outer ones.
    const [zone, ...more] = limitedBy(ownBody(chunks));
    assert.ok(zone, 'chunk transfers would fall under the general zones');
    assert.equal(more.length, 0);
    assert.ok((zones.get(zone) ?? 0) * CHUNK_SIZE >= 125e6, `zone ${zone} is too slow`);
    assert.match(chunks, /^\s*proxy_pass http:\/\/dead_drop;$/m);
    // Each would replace what the chunk location inherits from the API's.
    assert.doesNotMatch(chunks, /proxy_set_header|limit_conn|limit_req_status|error_page/);

    // The rest of the API: the general zone, and the stricter one for opening drops.
    assert.deepEqual(limitedBy(ownBody(location)).sort(), ['dead_drop_api', 'dead_drop_open']);
    assert.ok((zones.get('dead_drop_api') ?? 0) < (zones.get(zone) ?? 0));
  });

  test(`${api}: a refusal asks for a minute when opening a drop, and otherwise a second, which the page waits out`, async () => {
    const httpText = withoutComments(await read(http));
    const maps = new Map<string, [RegExp, string][]>();
    for (const [, name = '', body = ''] of httpText.matchAll(/^map \$uri \$(\w+) \{([^}]*)\}/gm)) {
      const entries = [...body.matchAll(/^\s*(\S+)\s+(\S+);$/gm)].map(
        ([, key = '', value = '']): [RegExp, string] => [
          key === 'default' ? /(?:)/ : new RegExp(key.replace(/^~/, '')),
          value,
        ],
      );
      maps.set(name, entries);
    }
    const lookUp = (name: string, uri: string) =>
      maps.get(name)?.find(([pattern]) => pattern.test(uri))?.[1];

    const [envelope] = blocks(withoutComments(await read(api)), /^\s*location @\w+ \{/gm);
    assert.ok(envelope, 'no 429 location');
    const name = /^\s*add_header Retry-After \$(\w+) always;$/m.exec(envelope)?.[1];
    assert.ok(name && maps.has(name), 'Retry-After comes from a map');

    const zones = rateZones(httpText);
    const opening = dialects.flatMap((routes) => [routes.pow, routes.session]);
    for (const route of opening) {
      assert.equal(lookUp(name, base + route), '60', route);
      // The same requests as the stricter zone counts.
      assert.notEqual(lookUp('dead_drop_open_key', base + route), '""', route);
    }
    const others = dialects.flatMap((routes) => [
      routes.keyCheck,
      routes.uploadComplete(ID),
      routes.fileChunk(ID, 0),
      routes.uploadChunk(ID, 0),
    ]);
    for (const route of [ROUTES.config, ...others]) {
      const seconds = Number(lookUp(name, base + route));
      assert.ok(
        seconds <= RATE_LIMIT_WAIT_MAX_SECONDS,
        `${route}: the page won't wait ${seconds} s`,
      );
      assert.ok(seconds * (zones.get('dead_drop_api') ?? 0) >= 1, `${route}: too soon to refill`);
      assert.equal(lookUp('dead_drop_open_key', base + route), '""', route);
    }
  });
}
