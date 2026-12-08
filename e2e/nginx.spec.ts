/**
 * The shipped nginx site config (deploy/nginx/dead-drop.conf) in front of the image, unchanged
 * but for its certificate's path: the `edge` server of `npm run test:e2e:nginx`. (The other
 * servers run the whole suite behind nginx with looser rate limits.) Every request from the tests
 * reaches nginx from one address, which these tests share with each other, so they run in order,
 * and in one browser: what they check is nginx's, not the browser's.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { request as httpsRequest } from 'node:https';
import { setTimeout as sleep } from 'node:timers/promises';
import type { APIRequestContext } from '@playwright/test';
import { EDGE_HTTP_PORT, EDGE_URL, nginxLogPath, SUB_BASE_PATH, SUB_URL } from './env.ts';
import { expect, test } from './fixtures.ts';
import { passwordInput } from './helpers.ts';

test.describe.configure({ mode: 'serial' });
test.skip(
  ({ browserName, isMobile }) => browserName !== 'chromium' || isMobile,
  'nginx’s behaviour, not the browser’s: one project runs it',
);
test.use({ baseURL: `${EDGE_URL}/` });

const HSTS = 'max-age=63072000';

test('replies carry nginx’s HSTS and the app’s own headers, and no nginx version', async ({
  request,
}) => {
  for (const path of ['/', '/api/v1/config']) {
    const response = await request.get(`${EDGE_URL}${path}`);
    expect(response.status(), path).toBe(200);
    const headers = response.headers();
    expect(headers['strict-transport-security'], path).toBe(HSTS);
    expect(headers['content-security-policy'], path).toContain("default-src 'self'");
    expect(headers.server, path).toBe('nginx');
  }
});

test('port 80 answers Let’s Encrypt from the webroot and sends everything else to HTTPS', async ({
  request,
}) => {
  const plain = `http://127.0.0.1:${EDGE_HTTP_PORT}`;
  const challenge = await request.get(`${plain}/.well-known/acme-challenge/e2e-token`);
  expect(challenge.status()).toBe(200);
  expect(await challenge.text()).toBe('e2e-token.thumbprint');
  const unknown = await request.get(`${plain}/.well-known/acme-challenge/unknown`);
  expect(unknown.status()).toBe(404);
  for (const path of ['/', '/api/v1/config?x=1', '/.well-known/other']) {
    const response = await request.get(`${plain}${path}`, { maxRedirects: 0 });
    expect(response.status(), path).toBe(301);
    expect(response.headers().location, path).toBe(`https://127.0.0.1${path}`);
  }
});

test('a backslash in the path reaches the app, which refuses it (REVIEW.md L1)', async () => {
  // nginx's `location /api/` doesn't match `/api\v1/…`, so its rate limits don't apply: the app
  // must refuse the path itself. (fetch would turn the backslash into a slash.)
  for (const path of ['/api\\v1/session', '/api\\v1/pow']) {
    const { status, body } = await rawPost(path);
    expect(status, path).toBe(400);
    expect(JSON.parse(body), path).toEqual({
      error: { code: 'BAD_REQUEST', message: 'Malformed request path' },
    });
  }
});

test('opening drops is limited to bursts of 10, with the app’s error envelope', async ({
  request,
}) => {
  // 30 a minute, so the 11 that fit the burst take under 2 s, and the next ones are refused.
  const statuses: number[] = [];
  for (let i = 0; i < 16; i++) statuses.push((await askPow(request)).status());
  expect(statuses.slice(0, 11)).toEqual(Array(11).fill(200));
  expect(statuses.slice(11)).toContain(429);

  const refused = await askPow(request);
  expect(refused.status()).toBe(429);
  expect(await refused.json()).toEqual({
    error: { code: 'RATE_LIMITED', message: 'Too many requests' },
  });
  const headers = refused.headers();
  expect(headers['retry-after']).toBe('60');
  expect(headers['cache-control']).toBe('no-store');
  expect(headers['strict-transport-security']).toBe(HSTS);
  expect(headers['content-type']).toContain('application/json');
});

test('the page shows nginx’s refusal as “too many attempts”', async ({
  page,
  request,
  pageWatch,
}) => {
  pageWatch.allowStatus(429);
  await page.goto('./');
  await passwordInput(page).fill('violet kettle fjord 42');
  // The bucket refills one request every 2 s: empty it again just before opening.
  while ((await askPow(request)).status() !== 429);
  await page.getByRole('button', { name: 'Open drop' }).click();
  // Retry-After: 60 from nginx's envelope, not the generic text for an unreadable reply.
  await expect(page.getByRole('alert')).toHaveText('Too many attempts. Please try again in 1m.');
});

test('nginx logs no visitor’s address, with the site config or the path configs', async ({
  request,
}) => {
  // A refusal nginx makes itself, and logs at `error` with the client's address: a body over
  // client_max_body_size, on the site (edge) and under the path configs (sub).
  const big = Buffer.alloc(6 * 1024 * 1024);
  for (const url of [`${EDGE_URL}/api/v1/config`, `${SUB_URL}api/v1/config`]) {
    const response = await request.post(url, { data: big, failOnStatusCode: false });
    expect(response.status(), url).toBe(413);
  }
  await sleep(500); // nginx's output reaches its log file through `docker run`

  // Each nginx's own output, and the error log the shipped configs keep at `crit`.
  const edge = `${readFileSync(nginxLogPath('edge'), 'utf8')}\n${readCritLog('edge')}`;
  // Besides the 413, refusals (429s), a 404 on port 80 and two 400s went by above.
  expect(edge).not.toMatch(/client:|172\.\d+\.\d+\.\d+|127\.0\.0\.1|acme-challenge|\/api\b/);
  // The site around the path keeps its error log as it is (its own 404s name clients), but
  // nothing in it may come from the app's paths.
  const sub = `${readFileSync(nginxLogPath('sub'), 'utf8')}\n${readCritLog('sub')}`;
  expect(sub).not.toContain(`${SUB_BASE_PATH}/`);
});

function askPow(request: APIRequestContext) {
  return request.post(`${EDGE_URL}/api/v1/pow`, { data: {}, failOnStatusCode: false });
}

/** POSTs `{}` to a path exactly as given, over HTTPS (Node trusts the test certificate). */
function rawPost(path: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpsRequest(
      `${EDGE_URL}/`,
      { method: 'POST', path, headers: { 'content-type': 'application/json' } },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          body += chunk;
        });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
      },
    );
    req.on('error', reject);
    req.end('{}');
  });
}

/** The error log the shipped configs keep at `crit`: a file inside the nginx container. */
function readCritLog(name: 'edge' | 'sub'): string {
  const read = spawnSync(
    'docker',
    ['exec', `dead-drop-e2e-${name}-nginx`, 'cat', '/var/log/nginx/dead-drop.error.log'],
    { encoding: 'utf8' },
  );
  if (read.status !== 0) throw new Error(`could not read ${name}'s error log: ${read.stderr}`);
  return read.stdout;
}
