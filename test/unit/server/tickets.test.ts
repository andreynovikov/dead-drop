import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { describe, test } from 'node:test';
import { ApiError } from '../../../server/domain/errors.ts';
import { POW_TOKEN_PREFIX } from '../../../server/domain/pow.ts';
import { signToken } from '../../../server/domain/secrets.ts';
import { TICKET_PREFIX, TicketService } from '../../../server/domain/tickets.ts';
import { base64urlEncode, utf8Encode } from '../../../shared/encoding.ts';
import { TestClock } from '../../helpers/clock.ts';
import { newDropKey } from '../../helpers/fixtures.ts';

const TTL = 6 * 3_600_000;
const invalid = (err: unknown): boolean => err instanceof ApiError && err.code === 'TICKET_INVALID';

function setup() {
  const clock = new TestClock();
  const key = randomBytes(32);
  return { clock, key, tickets: new TicketService(key, TTL, clock) };
}

describe('TicketService', () => {
  test('a ticket resolves to its drop until it expires', () => {
    const { clock, tickets } = setup();
    const dropKey = newDropKey();
    const { ticket, expiresAt } = tickets.issue(dropKey);
    assert.equal(expiresAt, clock.now() + TTL);
    assert.equal(tickets.verify(ticket), dropKey);
    clock.advance(TTL - 1);
    assert.equal(tickets.verify(ticket), dropKey);
    clock.advance(1);
    assert.throws(() => tickets.verify(ticket), invalid);
  });

  test('cannot be re-pointed at another drop', () => {
    const { tickets } = setup();
    const { ticket } = tickets.issue(newDropKey());
    const [prefix, , mac] = ticket.split('.') as [string, string, string];
    const body = base64urlEncode(utf8Encode(JSON.stringify({ d: newDropKey(), e: 2 ** 50 })));
    assert.throws(() => tickets.verify(`${prefix}.${body}.${mac}`), invalid);
  });

  test('tickets from another instance are rejected', () => {
    const { clock, tickets } = setup();
    const other = new TicketService(randomBytes(32), TTL, clock).issue(newDropKey());
    assert.throws(() => tickets.verify(other.ticket), invalid);
  });

  test('a PoW token signed with the same key is not a ticket', () => {
    const { key, tickets } = setup();
    const pow = signToken(POW_TOKEN_PREFIX, key, { d: newDropKey(), e: 2 ** 50 });
    assert.throws(() => tickets.verify(pow), invalid);
  });

  test('a validly signed ticket must still carry a well-formed drop key', () => {
    // Defence in depth: the drop key becomes a directory name.
    const { key, tickets } = setup();
    for (const d of ['../../etc', newDropKey().toUpperCase(), 42, null]) {
      const ticket = signToken(TICKET_PREFIX, key, { d, e: 2 ** 50 });
      assert.throws(() => tickets.verify(ticket), invalid, String(d));
    }
    const noExpiry = signToken(TICKET_PREFIX, key, { d: newDropKey() });
    assert.throws(() => tickets.verify(noExpiry), invalid);
  });

  test('junk is rejected', () => {
    const { tickets } = setup();
    for (const junk of ['', 't1', 't1.a.b', 'x'.repeat(5000)]) {
      assert.throws(() => tickets.verify(junk), invalid);
    }
  });
});
