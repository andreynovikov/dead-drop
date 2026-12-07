import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { RateLimiter } from '../../../server/domain/rate-limit.ts';
import { TestClock } from '../../helpers/clock.ts';

describe('RateLimiter', () => {
  test('allows the hourly budget as a burst, then refuses with Retry-After', () => {
    const clock = new TestClock();
    const limiter = new RateLimiter(30, clock);
    for (let i = 0; i < 30; i++) assert.deepEqual(limiter.take('a'), { ok: true }, `#${i}`);
    const refused = limiter.take('a');
    assert.equal(refused.ok, false);
    // 30/h → one token every 120 s.
    assert.equal(!refused.ok && refused.retryAfterSeconds, 120);
  });

  test('refills continuously and caps at capacity', () => {
    const clock = new TestClock();
    const limiter = new RateLimiter(60, clock); // one token per minute
    for (let i = 0; i < 60; i++) limiter.take('a');
    assert.equal(limiter.take('a').ok, false);
    clock.advance(59_000);
    const almost = limiter.take('a');
    assert.equal(almost.ok, false);
    assert.equal(!almost.ok && almost.retryAfterSeconds, 1);
    clock.advance(1000);
    assert.equal(limiter.take('a').ok, true);
    assert.equal(limiter.take('a').ok, false);
    clock.advance(10 * 3_600_000); // long idle: back to exactly the burst capacity, not more
    let granted = 0;
    while (limiter.take('a').ok) granted++;
    assert.equal(granted, 60);
  });

  test('buckets are independent per key', () => {
    const limiter = new RateLimiter(1, new TestClock());
    assert.equal(limiter.take('a').ok, true);
    assert.equal(limiter.take('a').ok, false);
    assert.equal(limiter.take('b').ok, true);
  });

  test('memory stays bounded; idle (full) buckets are evicted first', () => {
    const clock = new TestClock();
    const limiter = new RateLimiter(10, clock, 100);
    for (let i = 0; i < 100; i++) limiter.take(`idle-${i}`);
    clock.advance(3_600_000); // all of those are full again
    for (let i = 0; i < 5; i++) limiter.take('busy');
    for (let i = 0; i < 50; i++) limiter.take(`new-${i}`);
    assert.ok(limiter.size <= 100, `size ${limiter.size}`);
    // The busy client's spent tokens survived eviction.
    let left = 0;
    while (limiter.take('busy').ok) left++;
    assert.equal(left, 5);
  });
});
