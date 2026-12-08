/**
 * The shipped nginx configs agree with the app: every upstream that keeps connections alive
 * closes idle ones before the app does, so nginx never sends a request on a connection the app
 * has just closed (a 502 that nginx can't retry for an upload).
 */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { KEEP_ALIVE_TIMEOUT_MS } from '../../../server/http/server.ts';

const CONFIGS = ['deploy/nginx/dead-drop.conf', 'deploy/nginx/dead-drop-path.http.conf'];
const UNIT_MS: Readonly<Record<string, number>> = { ms: 1, s: 1000, m: 60_000 };

/** An nginx time such as `4s`, `500ms` or `1m` (no unit: seconds), in milliseconds. */
function nginxMs(value: string): number {
  const match = /^(\d+)(ms|s|m)?$/.exec(value);
  assert.ok(match?.[1], `unexpected nginx time ${value}`);
  return Number(match[1]) * (UNIT_MS[match[2] ?? 's'] ?? Number.NaN);
}

for (const path of CONFIGS) {
  test(`${path}: idle upstream connections close before the app's do`, async () => {
    const text = await readFile(new URL(`../../../${path}`, import.meta.url), 'utf8');
    const upstreams = [...text.matchAll(/^upstream\s+\S+\s*\{([^}]*)\}/gm)];
    assert.ok(upstreams.length > 0, 'no upstream block');
    for (const [, body = ''] of upstreams) {
      const lines = body
        .split('\n')
        .map((line) => line.replace(/#.*/, '').trim())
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
