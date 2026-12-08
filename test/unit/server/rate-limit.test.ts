import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { LayeredLimiter, RateLimiter, SWEEP_MS } from '../../../server/domain/rate-limit.ts';
import { rateLimitKeys } from '../../../server/lib/ip.ts';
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

  test('memory stays bounded; idle (full) buckets make room for new ones', () => {
    const clock = new TestClock();
    const limiter = new RateLimiter(10, clock, 100);
    for (let i = 0; i < 100; i++) limiter.take(`idle-${i}`);
    clock.advance(3_600_000); // all of those are full again
    for (let i = 0; i < 5; i++) limiter.take('busy');
    for (let i = 0; i < 50; i++) limiter.take(`new-${i}`);
    assert.ok(limiter.size <= 100, `size ${limiter.size}`);
    assert.equal(limiter.size, 51, 'only the full buckets went');
    // The busy client's spent tokens survived.
    let left = 0;
    while (limiter.take('busy').ok) left++;
    assert.equal(left, 5);
  });

  test('a spent bucket is never evicted, however many new keys come (M6)', () => {
    const clock = new TestClock();
    const limiter = new RateLimiter(2, clock, 10);
    limiter.take('attacker');
    limiter.take('attacker');
    // Cycling through fresh prefixes used to push the attacker's bucket out, refilling it.
    for (let round = 0; round < 3; round++) {
      for (let i = 0; i < 1000; i++) limiter.take(`prefix-${round}-${i}`);
      clock.advance(SWEEP_MS);
    }
    assert.equal(limiter.size, 10);
    const refused = limiter.take('attacker');
    assert.equal(refused.ok, false);
    assert.equal(!refused.ok && refused.overflow, false, 'its own bucket, not the shared one');
  });

  test('while the table is full of spent buckets, new keys share one overflow bucket', () => {
    const clock = new TestClock();
    const limiter = new RateLimiter(3, clock, 2);
    limiter.take('a');
    limiter.take('b');
    for (const key of ['c', 'd', 'e']) assert.equal(limiter.take(key).ok, true, key);
    const refused = limiter.take('f');
    assert.equal(refused.ok, false);
    assert.equal(!refused.ok && refused.overflow, true);
    assert.equal(limiter.take('a').ok, true, 'known keys keep their own buckets');
    assert.equal(limiter.size, 2);
  });

  test('full buckets are swept at most once per SWEEP_MS, not on every new key', () => {
    const clock = new TestClock();
    const limiter = new RateLimiter(3600, clock, 2); // a token per second
    limiter.take('a');
    limiter.take('b');
    clock.advance(1000); // both full again
    limiter.take('c'); // the table is full: a sweep makes room
    assert.equal(limiter.size, 1);
    limiter.take('a');
    clock.advance(1000); // 'a' and 'c' full again, but a sweep ran a second ago
    limiter.take('d');
    assert.equal(limiter.size, 2, "'d' went to the overflow bucket");
    clock.advance(SWEEP_MS);
    limiter.take('e');
    assert.equal(limiter.size, 1, "a sweep is due again: only 'e' is left");
  });
});

describe('LayeredLimiter', () => {
  /** An address in /64 number `n64` of /56 number `n56` of 2001:db8:5::/48. */
  const at = (n56: number, n64: number) =>
    rateLimitKeys(`2001:db8:5:${(n56 * 256 + n64).toString(16)}::1`);

  test('each /56 gets 4× and each /48 16× the budget of a /64', () => {
    const limiter = new LayeredLimiter(2, new TestClock());
    for (let n56 = 0; n56 < 4; n56++) {
      for (let n64 = 0; n64 < 4; n64++) {
        assert.equal(limiter.take(at(n56, n64)).ok, true);
        assert.equal(limiter.take(at(n56, n64)).ok, true);
        assert.equal(limiter.take(at(n56, n64)).ok, false, 'the /64 is spent');
      }
      assert.equal(limiter.take(at(n56, 4)).ok, false, 'the /56 is spent');
    }
    const refused = limiter.take(at(4, 0));
    assert.equal(refused.ok, false, 'the /48 is spent');
    // 32/h: a token every 112.5 s.
    assert.equal(!refused.ok && refused.retryAfterSeconds, 113);
    assert.equal(limiter.take(rateLimitKeys('2001:db8:6::1')).ok, true, 'another /48');
    assert.equal(limiter.take(['203.0.113.9']).ok, true, 'IPv4 has one bucket');
    assert.equal(limiter.take(['203.0.113.9']).ok, true);
    assert.equal(limiter.take(['203.0.113.9']).ok, false);
  });

  test('a refusal costs nothing: no layer is charged', () => {
    const limiter = new LayeredLimiter(2, new TestClock());
    for (let n64 = 0; n64 < 4; n64++) {
      limiter.take(at(0, n64));
      limiter.take(at(0, n64));
    }
    // The first /56 is spent. Refusals there must not drain the /48 the others share.
    for (let i = 0; i < 100; i++) assert.equal(limiter.take(at(0, 4)).ok, false);
    for (let n64 = 0; n64 < 4; n64++) {
      assert.equal(limiter.take(at(1, n64)).ok, true);
      assert.equal(limiter.take(at(1, n64)).ok, true);
    }
  });
});
