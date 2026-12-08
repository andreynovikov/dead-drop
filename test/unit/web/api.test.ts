import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { ERROR_CODES, ERROR_STATUS, ROUTES, UPLOAD_KEY_HEADER } from '../../../shared/contract.ts';
import { ApiClient, ApiClientError, type Fetch } from '../../../web/src/core/api.ts';
import { generateCode } from '../../../web/src/core/password.ts';
import { backoffDelay } from '../../../web/src/core/retry.ts';

const KEY = `ddk_${'K'.repeat(43)}`;

interface Sent {
  readonly url: string;
  readonly init: RequestInit;
}

function client(
  reply: () => Response | Promise<Response>,
  baseUrl = 'http://x.test/',
): {
  api: ApiClient;
  sent: Sent[];
} {
  const sent: Sent[] = [];
  const fetch: Fetch = async (url, init) => {
    sent.push({ url, init });
    return reply();
  };
  return { api: new ApiClient({ baseUrl, fetch }), sent };
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });

async function failure(call: Promise<unknown>): Promise<ApiClientError> {
  try {
    await call;
  } catch (err) {
    assert.ok(err instanceof ApiClientError, String(err));
    return err;
  }
  assert.fail('expected a failure');
}

describe('ApiClient requests', () => {
  test('secrets go in headers; JSON and bytes bodies are labelled', async () => {
    const { api, sent } = client(() => new Response(null, { status: 204 }));
    await api.createUpload('T', KEY, {
      size: 1,
      chunkCount: 1,
      fileSalt: 's',
      meta: 'm',
      ttlSeconds: 60,
      burn: false,
    });
    await api.putChunk('T', 'U', 3, new Uint8Array([1, 2]));
    await api.cancelUpload('T', 'U');
    const [create, put, del] = sent;
    assert.equal(create?.url, `http://x.test${ROUTES.uploads}`);
    assert.equal(create?.init.method, 'POST');
    assert.deepEqual(create?.init.headers, {
      authorization: 'Bearer T',
      [UPLOAD_KEY_HEADER]: KEY,
      'content-type': 'application/json',
    });
    assert.equal(JSON.parse(String(create?.init.body)).ttlSeconds, 60);
    assert.equal(put?.url, `http://x.test${ROUTES.uploadChunk('U', 3)}`);
    assert.equal(put?.init.method, 'PUT');
    assert.deepEqual(put?.init.headers, {
      authorization: 'Bearer T',
      'content-type': 'application/octet-stream',
    });
    assert.deepEqual(put?.init.body, new Uint8Array([1, 2]));
    assert.equal(del?.init.method, 'DELETE');
    assert.equal(del?.init.body, undefined);
    for (const { url } of sent) assert.equal(new URL(url).search, '', 'no query strings');
  });

  test('a value that is not an upload key is never sent (it may be a drop password)', async () => {
    const { api, sent } = client(() => new Response(null, { status: 204 }));
    for (const value of [generateCode(), 'correct horse battery staple', 'ddk_short', '']) {
      for (const call of [
        api.checkKey(value),
        api.deleteFile('T', value, 'F'),
        api.deleteAll('T', value),
        api.completeUpload('T', value, 'U'),
      ]) {
        const err = await failure(call);
        assert.equal(err.code, 'KEY_INVALID');
        assert.equal(err.status, ERROR_STATUS.KEY_INVALID);
      }
    }
    assert.equal(sent.length, 0);
  });

  test('204 resolves to undefined; 200 to the parsed body', async () => {
    assert.equal(
      await client(() => new Response(null, { status: 204 })).api.cancelUpload('T', 'U'),
      undefined,
    );
    const config = { version: '1' };
    assert.deepEqual(await client(() => json(200, config)).api.config(), config);
  });

  test('a 200 that is not JSON is UNEXPECTED, not a SyntaxError', async () => {
    const err = await failure(client(() => new Response('<html>')).api.config());
    assert.equal(err.code, 'UNEXPECTED');
  });
});

describe('ApiClient errors', () => {
  test('every contract error code is recognised, with status and Retry-After', async () => {
    for (const code of ERROR_CODES) {
      const err = await failure(
        client(() =>
          json(429, { error: { code, message: 'm' } }, { 'retry-after': '7' }),
        ).api.config(),
      );
      assert.equal(err.code, code);
      assert.equal(err.status, 429);
      assert.equal(err.message, 'm');
      assert.equal(err.retryAfterSeconds, 7);
    }
  });

  test('anything else is UNEXPECTED', async () => {
    for (const body of [
      '<html>502</html>',
      JSON.stringify({ error: { code: 'NOPE', message: 'm' } }),
      JSON.stringify({ error: { code: 'NOT_FOUND' } }),
      JSON.stringify({ error: 'NOT_FOUND' }),
      'null',
    ]) {
      const err = await failure(client(() => new Response(body, { status: 502 })).api.config());
      assert.equal(err.code, 'UNEXPECTED', body);
      assert.equal(err.status, 502);
      assert.equal(err.retryAfterSeconds, undefined);
    }
  });

  test('no response at all is NETWORK, status 0', async () => {
    const err = await failure(
      client(() => {
        throw new TypeError('fetch failed');
      }).api.config(),
    );
    assert.equal(err.code, 'NETWORK');
    assert.equal(err.status, 0);
  });

  test('an abort rejects with the signal’s reason, not a network error', async () => {
    const controller = new AbortController();
    const reason = new Error('stop');
    const { api } = client(() => {
      controller.abort(reason);
      throw new DOMException('aborted', 'AbortError');
    });
    await assert.rejects(api.config(controller.signal), (err) => err === reason);
  });

  test('only transient failures are retryable', () => {
    const retryable = (code: ApiClientError['code'], status: number) =>
      new ApiClientError(code, status, '').retryable;
    assert.equal(retryable('NETWORK', 0), true);
    assert.equal(retryable('INTERNAL', 500), true);
    assert.equal(retryable('UNEXPECTED', 502), true);
    assert.equal(retryable('UNEXPECTED', 503), true);
    assert.equal(retryable('UNEXPECTED', 507), false);
    assert.equal(retryable('UNEXPECTED', 404), false);
    for (const code of [
      'DISK_LOW',
      'QUOTA_GLOBAL',
      'BAD_CHUNK',
      'TICKET_INVALID',
      'RATE_LIMITED',
    ] as const) {
      assert.equal(retryable(code, 400), false, code);
    }
  });
});

describe('backoffDelay', () => {
  test('doubles per attempt from 0.5 s, with ±25 % jitter', () => {
    for (let i = 0; i < 200; i++) {
      for (const [attempt, base] of [
        [1, 500],
        [2, 1000],
        [3, 2000],
      ] as const) {
        const ms = backoffDelay(attempt);
        assert.ok(ms >= base * 0.75 && ms <= base * 1.25, `${attempt}: ${ms}`);
      }
    }
  });
});
