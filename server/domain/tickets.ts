/**
 * Session tickets: signed bearer tokens binding a client to one drop for a limited time, issued
 * after a successful proof of work. Stateless: the server keeps nothing per session.
 */
import type { Clock } from '../lib/clock.ts';
import { ApiError } from './errors.ts';
import { DROP_KEY_PATTERN, openToken, signToken } from './secrets.ts';

export const TICKET_PREFIX = 't1';

export class TicketService {
  private readonly key: Uint8Array;
  private readonly ttlMs: number;
  private readonly clock: Clock;

  constructor(key: Uint8Array, ttlMs: number, clock: Clock) {
    this.key = key;
    this.ttlMs = ttlMs;
    this.clock = clock;
  }

  issue(dropKey: string): { readonly ticket: string; readonly expiresAt: number } {
    const expiresAt = this.clock.now() + this.ttlMs;
    return { ticket: signToken(TICKET_PREFIX, this.key, { d: dropKey, e: expiresAt }), expiresAt };
  }

  /** Returns the drop key, or throws TICKET_INVALID. */
  verify(ticket: string): string {
    const payload = openToken(TICKET_PREFIX, this.key, ticket);
    if (typeof payload === 'object' && payload !== null) {
      const { d, e } = payload as Record<string, unknown>;
      if (
        typeof d === 'string' &&
        DROP_KEY_PATTERN.test(d) &&
        typeof e === 'number' &&
        e > this.clock.now()
      ) {
        return d;
      }
    }
    throw new ApiError('TICKET_INVALID', 'Session expired or invalid; open the drop again');
  }
}
