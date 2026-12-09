/**
 * withRetries (review L13): a refusal with a short Retry-After is waited out and the request sent
 * again, apart from the retries for network and server failures; any other refusal stands.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ApiClientError } from '../../../web/src/core/api.ts';
import {
  RATE_LIMIT_WAIT_MAX_SECONDS,
  RATE_LIMIT_WAITS,
  type RetryPolicy,
  rateLimitDelay,
  withRetries,
} from '../../../web/src/core/retry.ts';

const limited = (seconds?: number) =>
  new ApiClientError('RATE_LIMITED', 429, 'Too many requests', seconds);
const network = () => new ApiClientError('NETWORK', 0, 'offline');

/** An attempt that fails with each of `errors` in turn, then succeeds. */
function failing(errors: readonly unknown[]) {
  let calls = 0;
  return {
    attempt: async () => {
      const err = errors[calls++];
      if (err !== undefined) throw err;
      return 'ok';
    },
    calls: () => calls,
  };
}

/** A policy that doesn't sleep, and records the Retry-After of each wait. */
function recording(retries: number) {
  const waited: number[] = [];
  const policy: RetryPolicy = {
    retries,
    retryDelayMs: () => 0,
    rateLimitDelayMs: (seconds) => {
      waited.push(seconds);
      return 0;
    },
  };
  return { policy, waited };
}

test('a short Retry-After is waited out, as long as it asks, apart from the retries', async () => {
  const { policy, waited } = recording(1);
  const { attempt, calls } = failing([
    limited(1),
    network(),
    limited(0),
    limited(RATE_LIMIT_WAIT_MAX_SECONDS),
  ]);
  assert.equal(await withRetries(attempt, policy), 'ok');
  assert.deepEqual(waited, [1, 0, RATE_LIMIT_WAIT_MAX_SECONDS]);
  assert.equal(calls(), 5);
});

test('a long, missing or negative Retry-After stands at once', async () => {
  for (const seconds of [RATE_LIMIT_WAIT_MAX_SECONDS + 1, 60, undefined, -1]) {
    const { policy, waited } = recording(3);
    const refusal = limited(seconds);
    const { attempt, calls } = failing([refusal]);
    await assert.rejects(withRetries(attempt, policy), (err) => err === refusal);
    assert.deepEqual(waited, [], `Retry-After ${seconds}`);
    assert.equal(calls(), 1);
  }
});

test(`a request waits out at most ${RATE_LIMIT_WAITS} refusals`, async () => {
  const { policy, waited } = recording(3);
  const { attempt, calls } = failing(
    Array.from({ length: RATE_LIMIT_WAITS + 1 }, () => limited(1)),
  );
  await assert.rejects(withRetries(attempt, policy), { code: 'RATE_LIMITED' });
  assert.equal(waited.length, RATE_LIMIT_WAITS);
  assert.equal(calls(), RATE_LIMIT_WAITS + 1);
});

test('with retries: 0, a short rate limit is still waited out, but a network failure stands', async () => {
  const { policy, waited } = recording(0);
  assert.equal(await withRetries(failing([limited(1)]).attempt, policy), 'ok');
  assert.deepEqual(waited, [1]);
  await assert.rejects(withRetries(failing([network()]).attempt, policy), { code: 'NETWORK' });
});

test('cancelling stops a wait at once', async () => {
  const controller = new AbortController();
  const policy: RetryPolicy = { rateLimitDelayMs: () => 60_000 };
  const started = Date.now();
  setTimeout(() => controller.abort(new Error('cancelled')), 20);
  await assert.rejects(
    withRetries(failing([limited(1)]).attempt, policy, controller.signal),
    /cancelled/,
  );
  assert.ok(Date.now() - started < 5_000);
});

test('the default wait is what Retry-After asks, and at most a quarter more', () => {
  for (let i = 0; i < 200; i++) {
    const ms = rateLimitDelay(2);
    assert.ok(ms >= 2000 && ms <= 2500, String(ms));
  }
});
