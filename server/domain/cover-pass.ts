/**
 * Cover passes (M13): the signed token in the cover cookie. With DD_COVER=on the site's root shows
 * an image compressor, and the app's own files are served only to a browser holding a pass. A
 * browser gets one by opening a drop that has files, or by checking a valid upload key: things only
 * a picture of ours leads to. Stateless like tickets, with a purpose prefix and an HMAC subkey of
 * its own, so a ticket or a PoW challenge can never pass as one. It lasts a ticket's lifetime.
 */
import type { Clock } from '../lib/clock.ts';
import { openToken, signToken } from './secrets.ts';

export const COVER_PASS_PREFIX = 'c1';

export class CoverPasses {
  private readonly key: Uint8Array;
  private readonly ttlMs: number;
  private readonly clock: Clock;

  constructor(key: Uint8Array, ttlMs: number, clock: Clock) {
    this.key = key;
    this.ttlMs = ttlMs;
    this.clock = clock;
  }

  /** A new pass, and how long it lasts in whole seconds (for the cookie's Max-Age). */
  issue(): { readonly token: string; readonly maxAgeSeconds: number } {
    const expiresAt = this.clock.now() + this.ttlMs;
    return {
      token: signToken(COVER_PASS_PREFIX, this.key, { e: expiresAt }),
      maxAgeSeconds: Math.floor(this.ttlMs / 1000),
    };
  }

  /** Whether `token` is an authentic pass that hasn't expired. */
  valid(token: string): boolean {
    const payload = openToken(COVER_PASS_PREFIX, this.key, token);
    if (typeof payload !== 'object' || payload === null) return false;
    const { e } = payload as Record<string, unknown>;
    return typeof e === 'number' && e > this.clock.now();
  }
}
