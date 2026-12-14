/**
 * Server-side secrets and signed tokens.
 * One random instance secret is split by HMAC labels into independent subkeys, so a value signed
 * for one purpose (a PoW challenge) can never pass as another (a session ticket).
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { base64urlDecode, base64urlEncode, utf8Decode, utf8Encode } from '../../shared/encoding.ts';

const LABELS = {
  cover: 'dead-drop/v1/cover',
  dropKey: 'dead-drop/v1/drop-key',
  dropSecret: 'dead-drop/v1/drop-secret',
  pow: 'dead-drop/v1/pow',
  ticket: 'dead-drop/v1/ticket',
} as const;

/** Drop folder names: hex HMAC of the lookup ID (docs/PLAN.md §3). */
export const DROP_KEY_PATTERN = /^[0-9a-f]{64}$/;

const MAX_TOKEN_LENGTH = 1024;

function hmac(key: Uint8Array, data: Uint8Array | string): Buffer {
  return createHmac('sha256', key).update(data).digest();
}

export class ServerSecrets {
  readonly coverKey: Buffer;
  readonly powKey: Buffer;
  readonly ticketKey: Buffer;
  private readonly dropKeyKey: Buffer;
  private readonly dropSecretKey: Buffer;

  constructor(serverSecret: Uint8Array) {
    if (serverSecret.length !== 32) throw new RangeError('server secret must be 32 bytes');
    this.coverKey = hmac(serverSecret, LABELS.cover);
    this.dropKeyKey = hmac(serverSecret, LABELS.dropKey);
    this.dropSecretKey = hmac(serverSecret, LABELS.dropSecret);
    this.powKey = hmac(serverSecret, LABELS.pow);
    this.ticketKey = hmac(serverSecret, LABELS.ticket);
  }

  /** Folder name for a drop. Without the instance secret it can't be linked to a password. */
  dropKeyFor(lookupId: Uint8Array): string {
    return hmac(this.dropKeyKey, lookupId).toString('hex');
  }

  /**
   * The drop's secret (DROP_SECRET_BYTES), sent with every session: the browser mixes it into the
   * drop's meta and file keys (format v1, review L9), so a copy of drops/ is no offline test of
   * password guesses without the instance secret too. Never stored or logged.
   */
  dropSecretFor(lookupId: Uint8Array): Buffer {
    return hmac(this.dropSecretKey, lookupId);
  }
}

function mac(key: Uint8Array, signed: string): string {
  return base64urlEncode(hmac(key, signed));
}

/** `<prefix>.<base64url(JSON payload)>.<base64url(HMAC)>` */
export function signToken(prefix: string, key: Uint8Array, payload: unknown): string {
  const signed = `${prefix}.${base64urlEncode(utf8Encode(JSON.stringify(payload)))}`;
  return `${signed}.${mac(key, signed)}`;
}

/** The token's payload if it is well-formed, carries `prefix` and is authentic; otherwise null. */
export function openToken(prefix: string, key: Uint8Array, token: string): unknown {
  if (token.length > MAX_TOKEN_LENGTH) return null;
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== prefix) return null;
  const body = parts[1] ?? '';
  const expected = Buffer.from(mac(key, `${prefix}.${body}`));
  const actual = Buffer.from(parts[2] ?? '');
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return null;
  try {
    return JSON.parse(utf8Decode(base64urlDecode(body)));
  } catch {
    return null;
  }
}
