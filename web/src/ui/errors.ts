/** Turns any failure into a sentence for the user. Raw server messages are never shown. */
import { ApiClientError } from '../core/api.ts';
import { CryptoError } from '../core/crypto.ts';
import { strings } from './strings.ts';

export function isAbort(err: unknown): boolean {
  return err instanceof DOMException && err.name === 'AbortError';
}

export function messageFor(err: unknown): string {
  if (err instanceof ApiClientError) {
    if (err.code === 'RATE_LIMITED' && err.retryAfterSeconds !== undefined) {
      return strings.rateLimitedFor(err.retryAfterSeconds);
    }
    return strings.errors[err.code];
  }
  if (err instanceof CryptoError) return strings.cryptoErrors[err.code];
  return strings.unknownError;
}

/** The error code, for `data-error` attributes the tests and styles can match on. */
export function codeOf(err: unknown): string {
  if (err instanceof ApiClientError || err instanceof CryptoError) return err.code;
  return isAbort(err) ? 'ABORTED' : 'UNKNOWN';
}
