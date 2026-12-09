import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { describe, test } from 'node:test';
import { ApiError } from '../../../server/domain/errors.ts';
import {
  MAX_SURGE_BITS,
  POW_TOKEN_PREFIX,
  POW_TTL_MS,
  PowService,
  PowSurge,
  powDigest,
} from '../../../server/domain/pow.ts';
import { signToken } from '../../../server/domain/secrets.ts';
import { TICKET_PREFIX } from '../../../server/domain/tickets.ts';
import { base64urlEncode, utf8Encode } from '../../../shared/encoding.ts';
import { leadingZeroBits } from '../../../shared/pow.ts';
import { powDigest as corePowDigest, powSeed, solvePow } from '../../../web/src/core/pow.ts';
import { TestClock } from '../../helpers/clock.ts';
import { captureLogger } from '../../helpers/fixtures.ts';

const DIFFICULTY = 8;

function powError(reason: RegExp) {
  return (err: unknown): boolean =>
    err instanceof ApiError && err.code === 'POW_INVALID' && reason.test(err.message);
}

function setup(difficulty = DIFFICULTY) {
  const clock = new TestClock();
  const key = randomBytes(32);
  return { clock, key, service: new PowService(key, difficulty, clock) };
}

/** A nonce that does NOT meet the difficulty. */
function failingNonce(token: string, difficulty: number): number {
  for (let n = 0; ; n++) if (leadingZeroBits(powDigest(token, n)) < difficulty) return n;
}

describe('server PoW digest', () => {
  test('matches the browser implementation bit for bit', () => {
    const token = 'p1.some.token';
    for (const nonce of [0, 1, 255, 2 ** 32, 2 ** 32 + 7, Number.MAX_SAFE_INTEGER]) {
      assert.deepEqual(
        new Uint8Array(powDigest(token, nonce)),
        corePowDigest(powSeed(token), nonce),
        `nonce ${nonce}`,
      );
    }
  });
});

describe('PowService', () => {
  test('issues a challenge the browser solver can answer, exactly once', async () => {
    const { service, clock } = setup();
    const challenge = service.issue();
    assert.equal(challenge.difficulty, DIFFICULTY);
    assert.equal(challenge.expiresAt, clock.now() + POW_TTL_MS);
    assert.ok(challenge.token.startsWith(`${POW_TOKEN_PREFIX}.`));

    const nonce = await solvePow(challenge.token, challenge.difficulty);
    service.verify(challenge.token, nonce);
    assert.equal(service.spentCount, 1);
    assert.throws(() => service.verify(challenge.token, nonce), powError(/already used/));
  });

  test('challenges are unique', () => {
    const { service } = setup();
    assert.notEqual(service.issue().token, service.issue().token);
  });

  test('insufficient work is rejected and does not burn the challenge', async () => {
    const { service } = setup();
    const { token } = service.issue();
    assert.throws(
      () => service.verify(token, failingNonce(token, DIFFICULTY)),
      powError(/Insufficient/),
    );
    service.verify(token, await solvePow(token, DIFFICULTY));
  });

  for (const nonce of [-1, 1.5, Number.NaN, 2 ** 53]) {
    test(`nonce ${nonce} is invalid`, () => {
      const { service } = setup();
      assert.throws(() => service.verify(service.issue().token, nonce), powError(/Invalid nonce/));
    });
  }

  test('expires after its TTL', async () => {
    const { service, clock } = setup();
    const { token } = service.issue();
    const nonce = await solvePow(token, DIFFICULTY);
    clock.advance(POW_TTL_MS);
    assert.throws(() => service.verify(token, nonce), powError(/expired/));
  });

  test('a challenge issued at a lower difficulty is refused after the difficulty is raised', async () => {
    const clock = new TestClock();
    const key = randomBytes(32);
    const easy = new PowService(key, 2, clock).issue();
    const nonce = await solvePow(easy.token, 2);
    const strict = new PowService(key, DIFFICULTY, clock);
    assert.throws(() => strict.verify(easy.token, nonce), powError(/too easy/));
  });

  test('a token with an edited difficulty or expiry is forged', async () => {
    const { service } = setup();
    const { token } = service.issue();
    const [prefix, , mac] = token.split('.') as [string, string, string];
    const edited = base64urlEncode(
      utf8Encode(JSON.stringify({ id: 'x', d: 0, e: Number.MAX_SAFE_INTEGER })),
    );
    const forged = `${prefix}.${edited}.${mac}`;
    assert.throws(() => service.verify(forged, 0), powError(/forged/));
  });

  test('tokens from another instance, tickets and junk are forged', async () => {
    const { service, key, clock } = setup();
    const other = new PowService(randomBytes(32), DIFFICULTY, clock).issue();
    assert.throws(() => service.verify(other.token, 0), powError(/forged/));
    const ticket = signToken(TICKET_PREFIX, key, { id: 'x', d: 64, e: clock.now() + 1000 });
    assert.throws(() => service.verify(ticket, 0), powError(/forged/));
    const wrongShape = signToken(POW_TOKEN_PREFIX, key, { d: DIFFICULTY });
    assert.throws(() => service.verify(wrongShape, 0), powError(/forged/));
    assert.throws(() => service.verify('nope', 0), powError(/forged/));
  });

  test('spent challenges are forgotten once they could no longer be replayed', async () => {
    const { service, clock } = setup(0);
    for (let i = 0; i < 5; i++) service.verify(service.issue().token, 0);
    assert.equal(service.spentCount, 5);
    clock.advance(POW_TTL_MS);
    service.verify(service.issue().token, 0);
    assert.equal(service.spentCount, 1);
  });
});

describe('PowSurge: a global budget for opening empty drops (review M6)', () => {
  const MINUTE = 60_000;
  // 60 an hour is 10 in the 10-minute window.
  function surge() {
    const clock = new TestClock();
    const { logger, lines } = captureLogger();
    return { clock, lines, surge: new PowSurge(60, clock, logger) };
  }
  const open = (s: PowSurge, times: number): void => {
    for (let i = 0; i < times; i++) s.opened();
  };

  test('a bit per doubling past the budget, measured over 10 minutes, at most 4', () => {
    const { surge: s } = surge();
    open(s, 10);
    assert.equal(s.extraBits(), 0); // 60 an hour: the budget, not past it
    open(s, 1);
    assert.equal(s.extraBits(), 1); // 66
    open(s, 9);
    assert.equal(s.extraBits(), 1); // 120: twice the budget
    open(s, 1);
    assert.equal(s.extraBits(), 2); // 126
    open(s, 60);
    assert.equal(s.extraBits(), 4); // 486: past 8 times
    open(s, 1000);
    assert.equal(s.extraBits(), MAX_SURGE_BITS);
    assert.equal(MAX_SURGE_BITS, 4);
  });

  test('opens leave the window after 10 minutes, and the level falls with them', () => {
    const { surge: s, clock, lines } = surge();
    open(s, 11); // at minute 0
    clock.advance(5 * MINUTE);
    open(s, 10); // at minute 5
    assert.equal(s.extraBits(), 2); // 21 in the window: 126 an hour
    clock.advance(5 * MINUTE - 1);
    assert.equal(s.extraBits(), 2); // minute 9 still holds minute 0
    clock.advance(1);
    assert.equal(s.extraBits(), 0); // minute 10: only minute 5's 10 opens
    clock.advance(5 * MINUTE);
    assert.equal(s.extraBits(), 0);
    // Each change is logged once, rises as warnings; no identifier exists to log.
    assert.deepEqual(
      lines.map((l) => [l.level, l.event, l.bits, l.emptyOpensPerHour]),
      [
        ['warn', 'pow.surge', 2, 126],
        ['info', 'pow.surge', 0, 60],
      ],
    );
  });

  test('PowService asks a surged difficulty, and holds its challenges to it', async () => {
    const { surge: s, clock } = surge();
    const service = new PowService(randomBytes(32), DIFFICULTY, clock, s);
    service.openedEmpty();
    assert.equal(service.issue().difficulty, DIFFICULTY);
    for (let i = 0; i < 20; i++) service.openedEmpty(); // 21 in the window: 126 an hour
    clock.advance(9 * MINUTE); // still in the window
    const hard = service.issue();
    assert.equal(hard.difficulty, DIFFICULTY + 2);

    // Work for the floor doesn't answer it: the signed token holds the raised difficulty.
    const bits = (n: number) => leadingZeroBits(powDigest(hard.token, n));
    let weak = 0;
    while (bits(weak) < DIFFICULTY || bits(weak) >= DIFFICULTY + 2) weak++;
    assert.throws(() => service.verify(hard.token, weak), powError(/Insufficient/));

    // The surge passes before the answer comes: the challenge stays good.
    clock.advance(MINUTE);
    assert.equal(service.issue().difficulty, DIFFICULTY);
    service.verify(hard.token, await solvePow(hard.token, hard.difficulty));
  });
});
